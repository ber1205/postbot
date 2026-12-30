/**
 * ApexSlide manifest v1 读取与素材导入（本地 catalog / import）。
 * 只读取 manifest 指定的 storage_root 内的相对路径，拒绝越界路径与缺失文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CloudError } from './cloud.js';
import { randomId, sanitizeFilename } from './store.js';
import { normalizeApexLanding, validatePromoLinks } from './copy.js';
import { assertDiskForImport, assertSystemHealthy } from './cleanup.js';
import { verifyPromoLink } from './linkHealth.js';
import { episodeSuffix } from './localize.js';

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

export function dramaMatchesWanted(wanted, drama) {
  if (!wanted || !wanted.size) return false;
  const dKey = dramaKeyOf(drama);
  if (wanted.has(dKey)) return true;
  // 兼容 StreamX 供应桥使用的 source:base_id 键，避免旧调用方/旧版本调用再次导入 0 条。
  return wanted.has(`${drama.source || ''}:${drama.base_id || ''}`);
}

function dramaKeyOf(drama) {
  return String(drama.drama_key || `${drama.source || 'apex'}:${drama.base_id || drama.name || ''}`);
}

function episodeTitle(drama, ep) {
  const base = String(drama.name_cn || drama.name || drama.primary_title || '素材').replace(/\s*第\s*\d+\s*集\s*$/, '').trim();
  const no = ep.series_no !== undefined && ep.series_no !== null ? ep.series_no : '';
  const lang = drama.lang || drama.language || drama.category || '';
  return `${base} ${episodeSuffix(lang, no, ep.asset_key || '')}`.trim();
}

function allowAppOnlyPolicy(agent) {
  const raw = agent && agent.store && agent.store.state ? agent.store.state.apexAllowAppOnly : undefined;
  if (raw !== undefined) return raw !== false && raw !== 0 && raw !== '0';
  return String(process.env.STREAMX_APEX_ALLOW_APP_ONLY || '').trim() !== '0';
}

function promoOf(drama) {
  const promo = drama.promo || {};
  const attributionReady = promo.attribution_ready !== undefined ? Boolean(promo.attribution_ready) : Boolean(promo.go_url);
  const linkError = String(promo.link_error || '');
  return {
    linkStatus: String(promo.link_status || (promo.go_url ? 'ok' : 'missing')),
    linkError,
    appOnly: promo.app_only === true || linkError === 'generic_app_link',
    goUrl: String(promo.go_url || ''),
    landingUrl: normalizeApexLanding(promo.landing_url || ''),
    theme: String(promo.theme || ''),
    dramaUrl: String(promo.drama_url || ''),
    appUrl: String(promo.app_url || ''),
    attributionReady,
  };
}

function expectedSubIdOf(agent) {
  return String(agent.store.state.apexSubId || process.env.STREAMX_APEX_SUB_ID || 'op_001').trim();
}

function promoValidation(agent, manifest, drama, promo, lang) {
  const expectedSub = expectedSubIdOf(agent);
  const ownerSub = String(manifest?.owner?.sub_id || '').trim();
  const errors = [];
  if (ownerSub && ownerSub !== expectedSub) errors.push(`manifest 归属账号为 ${ownerSub}，期望 ${expectedSub}`);
  if (!promo.attributionReady) errors.push('推广链接未就绪（attribution_ready=false）');
  if (promo.linkStatus !== 'ok') errors.push(`推广链接状态异常：${promo.linkStatus}`);
  const links = validatePromoLinks({
    language: lang,
    promoGoUrl: promo.goUrl,
    promoLandingUrl: promo.landingUrl,
    ownerSubId: expectedSub,
    source: String(drama.source || ''),
    baseId: String(drama.base_id || ''),
  });
  errors.push(...links.errors);
  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)],
    expectedSubId: expectedSub,
    ownerSubId: ownerSub,
    promoGoUrl: promo.goUrl,
    promoLandingUrl: promo.landingUrl,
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
  const expectedSubId = expectedSubIdOf(agent);
  const dramas = (Array.isArray(manifest.dramas) ? manifest.dramas : []).map((drama) => {
    const promo = promoOf(drama);
    const dub = dubOf(drama);
    const dKey = dramaKeyOf(drama);
    const lang = String(drama.lang || '').toLowerCase();
    const pv = promoValidation(agent, manifest, drama, promo, lang);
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
      lang,
      theme: String(drama.theme || promo.theme || ''),
      description: String(drama.description || ''),
      cover: drama.cover && coverFull && fs.existsSync(coverFull) ? coverFull : '',
      promo,
      promoOk: pv.ok,
      promoErrors: pv.errors,
      ownerSubId: pv.ownerSubId,
      expectedSubId,
      attributionReady: promo.attributionReady,
      dub,
      episodes,
      episodeCount: episodes.length,
      seriesTotal: Number(drama.series_total) || episodes.length,
      missingFiles: episodes.filter((e) => !e.exists).length,
      updatedAt: drama.updated_at || manifest.generated_at || '',
    };
  });
  return {
    ok: true,
    manifestExists: true,
    manifestPath,
    schema: manifest.schema,
    generatedAt: manifest.generated_at || '',
    storageRoot,
    storageExists: fs.existsSync(storageRoot),
    owner: manifest.owner || null,
    expectedSubId,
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

function buildDescription(drama) {
  // 这里只保存下载下来的简介文案；两个链接由统一文案渲染器生成，避免旧链接/额外 URL 混入正文。
  return String(drama.description || '').trim().slice(0, 5000);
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

  // 预估本次导入磁盘需求并做门禁；空间不足时直接阻止，避免下载/链接到一半失败。
  const plannedBytes = [];
  for (const drama of Array.isArray(manifest.dramas) ? manifest.dramas : []) {
    const dKey = dramaKeyOf(drama);
    const lang = String(drama.lang || '').toLowerCase();
    if (wantedLang && lang !== wantedLang) continue;
    if (!importAll && wantedDramas.size && !dramaMatchesWanted(wantedDramas, drama)) continue;
    for (const ep of Array.isArray(drama.episodes) ? drama.episodes : []) {
      const assetKey = String(ep.asset_key || '');
      if (!assetKey) continue;
      if (!importAll && wantedKeys.size && !wantedKeys.has(assetKey)) continue;
      if (!importAll && !wantedKeys.size && !wantedDramas.size) continue;
      const existingId = byRef.get(assetKey);
      const existing = existingId ? existingContents[existingId] : null;
      if (existing?.localPath && fs.existsSync(existing.localPath)) continue;
      plannedBytes.push(Number(ep.size_bytes) || 0);
    }
  }
  await assertSystemHealthy(agent, 'import');
  await assertDiskForImport(agent, plannedBytes.reduce((a, b) => a + b, 0));

  let processed = 0;
  for (const drama of Array.isArray(manifest.dramas) ? manifest.dramas : []) {
    const dKey = dramaKeyOf(drama);
    const lang = String(drama.lang || '').toLowerCase();
    if (wantedLang && lang !== wantedLang) continue;
    if (!importAll && wantedDramas.size && !dramaMatchesWanted(wantedDramas, drama)) continue;
    const promo = promoOf(drama);
    const pv = promoValidation(agent, manifest, drama, promo, lang);
    const description = buildDescription(drama);
    const episodes = Array.isArray(drama.episodes) ? drama.episodes : [];
    let linkCheck = null;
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
        const released = agent.store.state.releasedAssets && agent.store.state.releasedAssets[assetKey];
        if (released && (released.status === 'processed' || released.releaseStatus)) {
          errors.push({
            assetKey,
            error: '该素材已发布完成并释放，不能自动重新导入；如需新周期，请重新下载后刷新 manifest',
            code: 'E_ASSET_RELEASED',
          });
          continue;
        }
        // 生产推广链接强校验：账号、语种、剧、结构、就绪状态任意不符都拒绝导入
        if (!pv.ok) {
          errors.push({ assetKey, error: `推广链接校验失败：${pv.errors.join('；')}`, code: 'E_PROMO_INVALID' });
          continue;
        }
        if (!linkCheck) {
          linkCheck = await verifyPromoLink(agent, {
            promoGoUrl: pv.promoGoUrl,
            promoLandingUrl: pv.promoLandingUrl,
            apexSource: drama.source,
            apexBaseId: drama.base_id,
            language: lang,
            ownerSubId: pv.ownerSubId || pv.expectedSubId,
            appOnly: promo.appOnly,
            allowAppOnly: allowAppOnlyPolicy(agent),
          });
        }
        if (!linkCheck.ok) {
          errors.push({
            assetKey,
            error: `推广链接实测未通过：${linkCheck.reason || linkCheck.code}`,
            code: linkCheck.code || 'E_PROMO_LINK_UNHEALTHY',
          });
          continue;
        }
        const existingId = byRef.get(assetKey);
        if (existingId && existingContents[existingId]) {
          const existing = existingContents[existingId];
          if (existing.localPath && fs.existsSync(existing.localPath)) {
            const dubSource = lang === 'th' ? 'platform' : (dubOf(drama).verifiedLangs.includes(lang) ? 'verified' : 'platform');
            const ownerSubId = pv.ownerSubId || pv.expectedSubId;
            const refreshed = {
              ...existing,
              title: episodeTitle(drama, ep),
              description,
              language: lang,
              dramaKey: dKey,
              apexSource: String(drama.source || ''),
              apexBaseId: String(drama.base_id || ''),
              promoGoUrl: pv.promoGoUrl,
              promoLandingUrl: pv.promoLandingUrl,
              ownerSubId,
              attributionReady: promo.attributionReady,
              dubSource,
              verifiedLangs: dubOf(drama).verifiedLangs,
              platformLangs: dubOf(drama).platformLangs,
              updatedAt: new Date().toISOString(),
            };
            await agent.cloud.registerContent({
              id: existingId,
              title: refreshed.title,
              description: refreshed.description,
              filename: refreshed.filename,
              mime: refreshed.mime,
              size: refreshed.size,
              hash: refreshed.hash,
              source: 'apexslide',
              sourceRef: assetKey,
              language: lang,
              dramaKey: dKey,
              apexSource: refreshed.apexSource,
              apexBaseId: refreshed.apexBaseId,
              coverPath: refreshed.coverPath || refreshed.coverSourcePath || '',
              promoGoUrl: pv.promoGoUrl,
              promoLandingUrl: pv.promoLandingUrl,
              ownerSubId,
              dubSource,
              attributionReady: promo.attributionReady,
              storageState: 'READY',
            });
            existingContents[existingId] = refreshed;
            agent.store.save();
            results.push({ assetKey, contentId: existingId, skipped: true, refreshed: true, title: refreshed.title });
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
        // 封面复制到 StreamX 自己的 covers 目录：发布记录在源视频清理后仍可预览
        let coverLocal = '';
        const coverSrc = drama.cover ? resolveInside(storageRoot, drama.cover) : null;
        if (coverSrc && fs.existsSync(coverSrc) && fs.statSync(coverSrc).isFile()) {
          const ext = (path.extname(coverSrc) || '.jpg').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.jpg';
          coverLocal = path.join(agent.store.coversDir, `${contentId}${ext}`);
          try {
            if (!fs.existsSync(coverLocal)) fs.copyFileSync(coverSrc, coverLocal);
          } catch {
            coverLocal = '';
          }
        }
        const stat = fs.statSync(target);
        const hash = await sha256File(target);
        const now = new Date().toISOString();
        const dubSource = lang === 'th' ? 'platform' : (dubOf(drama).verifiedLangs.includes(lang) ? 'verified' : 'platform');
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
          apexSource: String(drama.source || ''),
          apexBaseId: String(drama.base_id || ''),
          coverPath: coverLocal,
          coverSourcePath: coverSrc || '',
          promoGoUrl: pv.promoGoUrl,
          promoLandingUrl: pv.promoLandingUrl,
          ownerSubId: pv.ownerSubId || pv.expectedSubId,
          attributionReady: promo.attributionReady,
          dubSource,
          verifiedLangs: dubOf(drama).verifiedLangs,
          platformLangs: dubOf(drama).platformLangs,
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
          apexSource: content.apexSource,
          apexBaseId: content.apexBaseId,
          coverPath: coverLocal || content.coverSourcePath,
          promoGoUrl: pv.promoGoUrl,
          promoLandingUrl: pv.promoLandingUrl,
          ownerSubId: content.ownerSubId,
          dubSource: content.dubSource,
          attributionReady: promo.attributionReady,
          storageState: 'READY',
        });
        existingContents[contentId] = content;
        agent.store.save();
        byRef.set(assetKey, contentId);
        if (!agent.store.state.usedAssets) agent.store.state.usedAssets = {};
        agent.store.state.usedAssets[assetKey] = {
          date: new Date().toISOString().slice(0, 10),
          language: lang,
          contentId,
          dramaKey: dKey,
          seriesTotal: Number(drama.series_total) || Number(drama.episodeCount) || 0,
        };
        results.push({
          assetKey,
          contentId,
          skipped: false,
          title: content.title,
          cover: Boolean(coverLocal),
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

/**
 * 显式同步 ApexSlide manifest 到已导入内容：
 * - 归属/promo/配音证据更新时同步；
 * - manifest 中不存在、owner 变更或推广未就绪的内容标记 STALE，避免继续进入排期/发布；
 * - 不删除本地文件，不改变历史素材，可再次 sync 恢复。
 */
export async function syncApexContents(agent) {
  if (!agent.store.paired) throw new CloudError('请先配对设备后再同步素材', 409, 'E_NOT_PAIRED');
  const { manifest, storageRoot } = loadManifest(agent);
  const expectedSub = expectedSubIdOf(agent);
  const dramas = new Map();
  const episodes = new Map();
  for (const drama of Array.isArray(manifest.dramas) ? manifest.dramas : []) {
    const key = dramaKeyOf(drama);
    dramas.set(key, drama);
    for (const ep of Array.isArray(drama.episodes) ? drama.episodes : []) {
      if (ep?.asset_key) episodes.set(String(ep.asset_key), { drama, ep, dramaKey: key });
    }
  }
  const contents = Object.values(agent.store.state.contents || {});
  let updated = 0;
  let stale = 0;
  let ready = 0;
  for (const content of contents) {
    if (!content || content.source !== 'apexslide') continue;
    const assetKey = String(content.sourceRef || '');
    const found = episodes.get(assetKey);
    const drama = found?.drama;
    const ep = found?.ep;
    const lang = String(content.language || drama?.lang || '').toLowerCase();
    const pv = drama && ep ? {
      promo: promoOf(drama),
      validation: promoValidation(agent, manifest, drama, promoOf(drama), lang),
    } : null;
    const localOk = Boolean(content.localPath && fs.existsSync(content.localPath));
    const released = agent.store.state.releasedAssets && agent.store.state.releasedAssets[assetKey];
    const alreadyReleased = Boolean(released && (released.status === 'processed' || released.releaseStatus));
    const ok = Boolean(pv && pv.validation.ok && localOk && !alreadyReleased && String(pv.validation.ownerSubId || '') === expectedSub);
    const dubSource = lang === 'th' ? 'platform' : (drama && dubOf(drama).verifiedLangs.includes(lang) ? 'verified' : 'platform');
    const patch = {
      ...content,
      language: lang || content.language,
      dramaKey: found?.dramaKey || content.dramaKey,
      apexSource: String(drama?.source || content.apexSource || ''),
      apexBaseId: String(drama?.base_id || content.apexBaseId || ''),
      promoGoUrl: ok ? String(pv.validation.promoGoUrl || content.promoGoUrl || '') : '',
      promoLandingUrl: ok ? String(pv.validation.promoLandingUrl || content.promoLandingUrl || '') : '',
      ownerSubId: ok ? String(pv.validation.ownerSubId || expectedSub) : String(pv?.validation.ownerSubId || content.ownerSubId || ''),
      attributionReady: ok,
      dubSource: ok ? dubSource : content.dubSource || dubSource,
      verifiedLangs: drama ? dubOf(drama).verifiedLangs : (content.verifiedLangs || []),
      platformLangs: drama ? dubOf(drama).platformLangs : (content.platformLangs || []),
      storageState: ok ? 'READY' : 'STALE',
      staleReason: ok ? '' : (alreadyReleased ? 'already_released' : (found ? (localOk ? (pv?.validation.ok ? 'owner_mismatch' : 'promo_invalid') : 'local_file_missing') : 'not_in_manifest')),
      updatedAt: new Date().toISOString(),
    };
    await agent.cloud.registerContent({
      id: content.id,
      title: patch.title || content.title,
      description: patch.description || '',
      filename: patch.filename || '',
      mime: patch.mime || 'video/mp4',
      size: Number(patch.size || content.size || 0),
      hash: patch.hash || content.hash,
      source: 'apexslide',
      sourceRef: assetKey,
      language: patch.language || '',
      dramaKey: patch.dramaKey || '',
      apexSource: patch.apexSource,
      apexBaseId: patch.apexBaseId,
      coverPath: patch.coverPath || patch.coverSourcePath || '',
      promoGoUrl: patch.promoGoUrl,
      promoLandingUrl: patch.promoLandingUrl,
      ownerSubId: patch.ownerSubId,
      dubSource: patch.dubSource,
      attributionReady: patch.attributionReady,
      storageState: patch.storageState,
    });
    agent.store.state.contents[content.id] = patch;
    updated += 1;
    if (ok) ready += 1;
    else stale += 1;
  }
  agent.store.save();
  return { ok: true, expectedSubId: expectedSub, total: updated, ready, stale, manifestPath: resolveManifestPath(agent), storageRoot };
}

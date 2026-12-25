// 多天滚动准备：只生成未来多天的素材选择元数据，实际仅导入“当天”的视频，避免预先占用 N 天磁盘。
import { CloudError } from './cloud.js';
import { listApexCatalog, importApexAssets } from './apex.js';
import { assertSystemHealthy } from './cleanup.js';
import { filterHealthyDramas } from './linkHealth.js';

function todayStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function isDramaEligible(drama, lang) {
  if (!drama || !drama.promoOk) return { ok: false, reason: '推广链接未就绪' };
  const episodes = (drama.episodes || []).filter((e) => e.exists && e.assetKey);
  if (!episodes.length) return { ok: false, reason: '没有可用的本地视频' };
  const verified = Array.isArray(drama.dub?.verifiedLangs) ? drama.dub.verifiedLangs : [];
  const platform = Array.isArray(drama.dub?.platformLangs) ? drama.dub.platformLangs : [];
  if (lang === 'th') {
    if (verified.includes('th') || platform.includes('th') || drama.lang === 'th') return { ok: true, episodes, dubSource: 'platform' };
    return { ok: false, reason: '无泰语平台标签' };
  }
  if (verified.includes(lang)) return { ok: true, episodes, dubSource: 'verified' };
  return { ok: false, reason: `未通过${lang}配音实测` };
}

export async function planRolling(agent, body = {}) {
  await assertSystemHealthy(agent, 'rolling-plan');
  const days = Math.min(7, Math.max(1, Number(body.days) || 1));
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.startDate || '')) ? String(body.startDate) : todayStr(0);
  const languages = (Array.isArray(body.languages) && body.languages.length ? body.languages : ['ja', 'th', 'ar', 'es'])
    .map((x) => String(x).toLowerCase())
    .filter((x) => ['ja', 'th', 'ar', 'es'].includes(x));
  const dailyDramas = Math.min(5, Math.max(1, Number(body.dailyDramas) || 2));
  const assetsPerDrama = Math.min(10, Math.max(1, Number(body.assetsPerDrama) || 5));
  const mode = body.mode === 'copy' ? 'copy' : 'hardlink';
  const prepareToday = body.prepareToday !== false;

  if (!languages.length) throw new CloudError('至少选择一个语种', 400, 'E_VALIDATION');
  const catalog = await listApexCatalog(agent);
  if (!catalog.manifestExists) {
    throw new CloudError('尚未找到 ApexSlide handoff manifest，请先刷新 ApexSlide 助手', 400, 'E_APEX_NO_MANIFEST');
  }

  const used = new Set(Object.keys(agent.store.state.usedAssets || {}));
  const reserved = new Set();
  const rules = { days, startDate, languages, dailyDramas, assetsPerDrama, mode, prepareToday };
  const selections = {};
  const warnings = [];
  for (const lang of languages) {
    const eligible = (catalog.dramas || []).filter((d) => {
      const e = isDramaEligible(d, lang);
      if (!e.ok && d.lang === lang) warnings.push(`${d.name || d.dramaKey}: ${e.reason}`);
      return e.ok;
    });
    // 发布前链接实测：自动跳过失败/回退/仍在排队剧目，只从同语种健康剧目中选
    const { healthy, skipped } = await filterHealthyDramas(agent, eligible, lang);
    for (const item of skipped || []) {
      warnings.push(`${item.name || item.dramaKey}: 推广链接实测未通过（${item.reason || item.code}），已跳过`);
    }
    const dramas = healthy;
    if (!dramas.length) warnings.push(`语种 ${lang} 没有符合条件（实测配音/推广就绪/文件存在/链接健康）的素材`);
    // 轮转起点按语种保存，避免每天总选同一批剧
    if (!agent.store.state.rollingPointer || typeof agent.store.state.rollingPointer !== 'object') agent.store.state.rollingPointer = {};
    let cursor = Number(agent.store.state.rollingPointer[lang] || 0) % Math.max(1, dramas.length);
    for (let day = 0; day < days; day += 1) {
      const date = addDays(startDate, day);
      const pickedDramas = [];
      const assetKeys = [];
      let scan = 0;
      while (pickedDramas.length < dailyDramas && scan < dramas.length && assetKeys.length < 15) {
        const drama = dramas[(cursor + scan) % dramas.length];
        scan += 1;
        const eps = [];
        for (const ep of drama.episodes) {
          if (eps.length >= assetsPerDrama) break;
          if (!ep.exists || !ep.assetKey) continue;
          if (used.has(ep.assetKey) || reserved.has(ep.assetKey)) continue;
          eps.push(ep.assetKey);
        }
        if (!eps.length) continue;
        pickedDramas.push({ dramaKey: drama.dramaKey, name: drama.name, lang: drama.lang, cover: Boolean(drama.cover), assetKeys: eps });
        for (const k of eps) {
          reserved.add(k);
          assetKeys.push(k);
        }
      }
      cursor = dramas.length ? (cursor + Math.max(1, dailyDramas)) % dramas.length : 0;
      selections[date] = selections[date] || {};
      selections[date][lang] = {
        dramas: pickedDramas,
        assetKeys,
        count: assetKeys.length,
        dramaCount: pickedDramas.length,
      };
    }
    agent.store.state.rollingPointer[lang] = cursor;
  }

  const plan = {
    id: `roll_${Date.now().toString(36)}`,
    createdAt: new Date().toISOString(),
    startDate,
    days,
    rules,
    selections,
    imported: {},
    warnings: [...new Set(warnings)],
  };
  agent.store.state.rollingRun = plan;
  agent.store.save();

  let prepared = null;
  if (prepareToday) {
    prepared = await prepareRollingDay(agent, startDate);
  }
  return {
    ok: true,
    plan: summarizeRolling(agent),
    prepared,
  };
}

export async function prepareRollingDay(agent, date) {
  await assertSystemHealthy(agent, 'rolling-prepare');
  const run = agent.store.state.rollingRun;
  if (!run) throw new CloudError('尚未生成多天滚动计划', 400, 'E_ROLLING_NO_PLAN');
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : run.startDate;
  const daySel = run.selections?.[targetDate];
  if (!daySel) throw new CloudError(`滚动计划中没有 ${targetDate} 的素材安排`, 404, 'E_ROLLING_NO_DAY');
  const assetKeys = Object.values(daySel).flatMap((x) => x.assetKeys || []);
  if (!assetKeys.length) throw new CloudError(`${targetDate} 没有待导入素材`, 400, 'E_ROLLING_EMPTY');
  const previous = run.imported?.[targetDate];
  if (previous?.ok && previous.importedIds?.length && previous.assetKeys?.length === assetKeys.length) {
    return { ok: true, date: targetDate, skipped: true, importedIds: previous.importedIds, errors: previous.errors || [], note: '该日期素材已导入' };
  }
  // importApexAssets 内部会做磁盘空间门禁 E_DISK_LOW，空间不足时直接阻止
  const res = await importApexAssets(agent, {
    all: false,
    assetKeys,
    mode: run.rules?.mode || 'hardlink',
    limit: assetKeys.length,
  });
  const items = Array.isArray(res.items) ? res.items : [];
  const record = {
    ok: items.length > 0 && !(res.errors || []).length,
    date: targetDate,
    preparedAt: new Date().toISOString(),
    assetKeys,
    importedIds: items.map((r) => r.contentId),
    results: items,
    errors: res.errors || [],
  };
  run.imported = run.imported || {};
  run.imported[targetDate] = record;
  agent.store.save();
  return { ...record, deferredDays: Object.keys(run.selections || {}).filter((d) => d > targetDate).length };
}

export function summarizeRolling(agent) {
  const run = agent.store.state.rollingRun;
  if (!run) return null;
  const today = todayStr(0);
  const days = Object.entries(run.selections || {}).map(([date, byLang]) => ({
    date,
    isToday: date === today,
    prepared: Boolean(run.imported?.[date]),
    languages: Object.fromEntries(Object.entries(byLang).map(([lang, sel]) => [lang, {
      dramaCount: sel.dramaCount,
      assetCount: sel.count,
      dramas: (sel.dramas || []).map((d) => ({ dramaKey: d.dramaKey, name: d.name, assetKeys: d.assetKeys })),
      assetKeys: sel.assetKeys,
    }])),
  }));
  return {
    id: run.id,
    createdAt: run.createdAt,
    startDate: run.startDate,
    days: run.days,
    rules: run.rules,
    warnings: run.warnings || [],
    schedule: days,
    imported: run.imported || {},
    today,
  };
}

export async function resetRolling(agent) {
  agent.store.state.rollingRun = null;
  agent.store.save();
  return { ok: true };
}

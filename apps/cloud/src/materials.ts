/**
 * v1.4 FIX-09：素材准备/就绪度只读视图。
 * 口径：
 * - 候选素材 = 该剧实际 READY 全量（不设定“每剧素材数”，不截断）
 * - 泰语按 5 集版验收：>=5 条 READY 即 readyForPlan（个别集数缺失不阻断，例如 ep2 已 PURGED）
 * - 未归组（无 drama_key/source_ref）单独提示 UNGROUPED_CONTENT，不混入其他剧
 */
import type { Env } from './env';
import { ensureSchema } from './schema';
import { loadAccountsMap, localDateInTz, QUOTA_LANGUAGE_TZ, QUOTA_LANG_LABELS, clipsPerDramaForPlatform, pad2 } from './quota-ledger';
import { isValidFacebookPageRow } from './fb-target';
import { parseEpisode } from './sessions-engine';
import { nowIso } from './util';

const LANGS = ['ja', 'es', 'ar', 'th'];

function parseAccLanguages(acc: any): string[] {
  try {
    const parsed = JSON.parse(String(acc?.languages_json || '[]'));
    return Array.isArray(parsed) ? parsed.map((x) => String(x).toLowerCase()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export async function buildMaterialsReadiness(env: Env, ownerId: string, opts?: { language?: string }): Promise<any> {
  await ensureSchema(env);
  const accountsMap = await loadAccountsMap(env, ownerId);
  const seatRows = (await env.DB.prepare(`SELECT * FROM account_matrix_slots WHERE owner_id = ?`).bind(ownerId).all<any>()).results || [];

  // 每个语种：ACTIVE + 绑定 + ONLINE + 语种覆盖 + FB 合法主页 的席位（与排期门禁一致）
  const seatsByLang: Record<string, any[]> = {};
  for (const row of seatRows) {
    const language = String(row.language || '').toLowerCase();
    const acc = row.account_id ? accountsMap.get(String(row.account_id)) : null;
    const platform = String(row.platform || '').toLowerCase();
    const accLangs = parseAccLanguages(acc);
    const online = !!acc && String(acc.status || '').toUpperCase() === 'ONLINE';
    const fbOk = platform !== 'facebook' || !acc ? true : isValidFacebookPageRow(acc);
    const usable =
      !!acc && String(row.state || '') === 'ACTIVE' && online && (accLangs.length === 0 || accLangs.includes(language)) && fbOk;
    if (!seatsByLang[language]) seatsByLang[language] = [];
    seatsByLang[language].push({
      seatId: row.id,
      platform,
      matrixLabel: row.matrix_label,
      accountId: acc ? String(acc.id) : null,
      accountLabel: acc ? String(acc.label || acc.target_name || acc.id) : null,
      clipsPerDrama: Number(row.clips_per_drama) || clipsPerDramaForPlatform(platform),
      usable,
    });
  }

  const rows =
    (await env.DB.prepare(
      `SELECT id, title, description, filename, drama_key, source_ref, source, language, storage_state, purged_at, attribution_ready, dub_source, owner_sub_id, created_at
       FROM contents WHERE owner_id = ? ORDER BY created_at ASC, id ASC LIMIT 6000`
    )
      .bind(ownerId)
      .all<any>()).results || [];

  const dramasByLang: Record<string, Map<string, any>> = {};
  const ungrouped: any[] = [];
  let readyTotal = 0;
  let purgedTotal = 0;
  let nonReadyTotal = 0;
  for (const row of rows) {
    const lang = String(row.language || '').toLowerCase();
    const state = String(row.storage_state ?? '').toUpperCase();
    const isPurged = state === 'PURGED' || !!row.purged_at;
    const isReady = !isPurged && (!state || state === 'READY');
    const attributionReady = row.attribution_ready !== 0 && row.attribution_ready !== false;
    const dubOk = !['ja', 'es', 'ar'].includes(lang) || String(row.dub_source || '').toLowerCase() === 'verified';
    const ownerOk = String(row.source || '').toLowerCase() !== 'apexslide' || !row.owner_sub_id || String(row.owner_sub_id) === 'op_001';
    const usable = isReady && attributionReady && dubOk && ownerOk;
    if (isPurged) purgedTotal += 1;
    else if (!usable) nonReadyTotal += 1;
    if (usable) readyTotal += 1;
    if (!LANGS.includes(lang)) continue;
    const hasGroup = !!row.drama_key || !!row.source_ref;
    if (!hasGroup && usable) {
      ungrouped.push({
        contentId: String(row.id),
        title: String(row.title || ''),
        language: lang,
        createdAt: row.created_at || null,
      });
    }
    const dramaKey = String(row.drama_key || row.source_ref || row.id);
    if (!dramasByLang[lang]) dramasByLang[lang] = new Map();
    let drama = dramasByLang[lang].get(dramaKey);
    if (!drama) {
      drama = {
        dramaKey,
        sourceRef: row.source_ref || null,
        readyContents: [],
        purgedContents: [],
        nonReadyCount: 0,
      };
      dramasByLang[lang].set(dramaKey, drama);
    }
    if (usable) {
      drama.readyContents.push({
        contentId: String(row.id),
        title: String(row.title || ''),
        filename: String(row.filename || ''),
        episode: parseEpisode(row.title, row.description, row.filename, dramaKey),
        attributionReady: row.attribution_ready !== 0 && row.attribution_ready !== false,
        createdAt: row.created_at || null,
      });
    } else if (isPurged) {
      drama.purgedContents.push({
        contentId: String(row.id),
        title: String(row.title || ''),
        episode: parseEpisode(row.title, row.description, row.filename, dramaKey),
      });
    } else {
      drama.nonReadyCount += 1;
    }
  }

  const targetLang = opts?.language ? String(opts.language).toLowerCase() : '';
  const languages = LANGS.filter((l) => !targetLang || l === targetLang).map((language) => {
    const seats = seatsByLang[language] || [];
    const usableSeats = seats.filter((s) => s.usable);
    const minRequired = usableSeats.length ? Math.max(...usableSeats.map((s) => s.clipsPerDrama)) : 2;
    const map = dramasByLang[language] || new Map<string, any>();
    const dramas = [...map.values()]
      .sort((a, b) => a.dramaKey.localeCompare(b.dramaKey))
      .map((d) => {
        const readyContents = d.readyContents.slice().sort((a: any, b: any) => {
          const ea = Number(a.episode ?? 9999);
          const eb = Number(b.episode ?? 9999);
          return ea - eb || String(a.title).localeCompare(String(b.title)) || String(a.contentId).localeCompare(String(b.contentId));
        });
        const readyCount = readyContents.length;
        const episodeNums = [...new Set(readyContents.map((c: any) => c.episode).filter((n: any) => Number.isFinite(n)))].sort((a, b) => a - b) as number[];
        const purgedEpisodeNums = [...new Set(d.purgedContents.map((c: any) => c.episode).filter((n: any) => Number.isFinite(n)))] as number[];
        const maxEpisode = Math.max(0, ...episodeNums, ...purgedEpisodeNums);
        const allSeen = new Set<number>([...episodeNums, ...purgedEpisodeNums]);
        const missingEpisodes: number[] = [];
        if (maxEpisode > 0) {
          for (let e = 1; e <= maxEpisode; e += 1) if (!episodeNums.includes(e) && !purgedEpisodeNums.includes(e)) missingEpisodes.push(e);
        }
        const purgedEpisodes = purgedEpisodeNums.filter((n) => !episodeNums.includes(n)).sort((a, b) => a - b);
        const acceptedVariant = language === 'th' ? (readyCount >= 5 ? 'th-5ep' : `th-${readyCount}ep`) : readyCount >= minRequired ? `${language}-ready` : null;
        const readyForPlan = readyCount >= minRequired && (language === 'th' ? readyCount >= 5 : true);
        const warnings: string[] = [];
        if (!readyForPlan) {
          warnings.push(
            language === 'th'
              ? `泰语 5 集版需 >=5 条 READY，当前仅 ${readyCount} 条（每账号每剧至少 ${minRequired} 条）`
              : `可用素材不足：需要至少 ${minRequired} 条 READY，当前 ${readyCount} 条`
          );
        }
        if (purgedEpisodes.length) warnings.push(`已 PURGED 的集数：${purgedEpisodes.join(',')}（不阻断 5 集版执行）`);
        if (missingEpisodes.length) warnings.push(`缺失集数：${missingEpisodes.join(',')}`);
        if (readyContents.some((c: any) => !c.attributionReady)) warnings.push('存在缺少推广归因链接的素材（attribution_ready=0）');
        return {
          dramaKey: d.dramaKey,
          sourceRef: d.sourceRef,
          readyCount,
          purgedCount: d.purgedContents.length,
          nonReadyCount: d.nonReadyCount,
          minRequired,
          readyForPlan,
          acceptedVariant,
          episodes: readyContents,
          episodeNumbers: episodeNums,
          purgedEpisodes,
          missingEpisodes,
          clips: readyContents.map((c: any) => ({ contentId: c.contentId, title: c.title, episode: c.episode })),
          warnings,
        };
      });
    return {
      language,
      languageLabel: QUOTA_LANG_LABELS[language] || language,
      timezone: QUOTA_LANGUAGE_TZ[language] || 'Asia/Shanghai',
      minRequired,
      seats: {
        total: seats.length,
        usable: usableSeats.length,
        matrix: seats.map((s) => ({ platform: s.platform, matrixLabel: s.matrixLabel, accountLabel: s.accountLabel, usable: s.usable })),
      },
      readyDramas: dramas.filter((d) => d.readyForPlan).length,
      totalDramas: dramas.length,
      dramas,
      extraContents: [],
    };
  });

  const warnings: string[] = [];
  if (ungrouped.length) warnings.push(`UNGROUPED_CONTENT：有 ${ungrouped.length} 条 READY 素材未归组（无 drama_key/source_ref），不会混入其他剧`);

  return {
    generatedAt: nowIso(),
    today: localDateInTz('Asia/Shanghai'),
    totals: {
      readyContents: readyTotal,
      purgedContents: purgedTotal,
      nonReadyContents: nonReadyTotal,
      ungroupedContents: ungrouped.length,
      dramas: languages.reduce((s, l) => s + l.totalDramas, 0),
      readyDramas: languages.reduce((s, l) => s + l.readyDramas, 0),
    },
    languages,
    ungrouped: { count: ungrouped.length, items: ungrouped },
    warnings,
  };
}

export { pad2 };

/**
 * ApexSlide 自动化备料桥（7 步）：
 * 1 查素材 → 2 判缺剧 → 3 领取 → 4 领链 → 5 请求下载 → 6 校验 → 7 回写导入
 * 仅在配置了自动化令牌时启用；未配置时自动关闭，不发起任何 ApexSlide 调用。
 * 令牌只从环境变量 STREAMX_APEX_AUTOMATION_TOKEN 或本机配置文件读取，绝不写入日志/返回值。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { request } from './net.js';
import { listApexCatalog, importApexAssets } from './apex.js';

const STEP_DEFS = [
  [1, 'search', '查素材'],
  [2, 'gap', '判缺剧'],
  [3, 'claim', '领取'],
  [4, 'link', '领链'],
  [5, 'request', '请求下载'],
  [6, 'verify', '校验'],
  [7, 'handoff', '回写导入'],
];

function defaultAutomationFile() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'StreamX', 'apex-automation.json');
}

export function resolveApexAutomationConfig() {
  let fileCfg = null;
  const filePath = process.env.STREAMX_APEX_AUTOMATION_FILE || defaultAutomationFile();
  try {
    if (fs.existsSync(filePath)) fileCfg = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    fileCfg = null;
  }
  const token = String(process.env.STREAMX_APEX_AUTOMATION_TOKEN || (fileCfg && fileCfg.token) || '').trim();
  const baseUrl = String(process.env.STREAMX_APEX_BASE_URL || (fileCfg && fileCfg.baseUrl) || 'https://apexslide.cc.cd').replace(/\/+$/, '');
  return {
    enabled: Boolean(token || (fileCfg && (fileCfg.cookie || (fileCfg.username && fileCfg.password)))),
    token,
    baseUrl,
    id: String((fileCfg && fileCfg.id) || 'streamx-runner'),
    subId: String((fileCfg && fileCfg.subId) || process.env.STREAMX_APEX_SUB_ID || '').trim(),
    configFile: filePath,
    cookie: String((fileCfg && fileCfg.cookie) || process.env.STREAMX_APEX_COOKIE || ''),
    username: String((fileCfg && fileCfg.username) || process.env.STREAMX_APEX_USERNAME || ''),
    password: String((fileCfg && fileCfg.password) || process.env.STREAMX_APEX_PASSWORD || ''),
    // 西语 App-only 大量存在；默认放行 generic_app_link，可通过配置显式关闭。
    allowAppOnly: !(
      (fileCfg && fileCfg.allowAppOnly === false) ||
      String(process.env.STREAMX_APEX_ALLOW_APP_ONLY || '').trim() === '0'
    ),
  };
}

async function ensureApexAuth(cfg) {
  if (cfg.cookie) return cfg.cookie;
  if (!cfg.username || !cfg.password) {
    throw Object.assign(new Error('ApexSlide 未配置 cookie 或 username/password'), { code: 'automation_disabled' });
  }
  const res = await request(`${cfg.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ username: cfg.username, password: cfg.password }),
    timeoutMs: 20000,
  });
  const data = res.json();
  if (!res.ok || !data || data.ok === false) {
    throw Object.assign(new Error((data && data.message) || `ApexSlide 登录失败 HTTP ${res.status}`), { code: 'automation_disabled' });
  }
  const raw = res.headers.raw || {};
  const cookies = Array.isArray(raw['set-cookie']) ? raw['set-cookie'] : [raw['set-cookie']].filter(Boolean);
  const session = cookies.map((v) => String(v).split(';')[0]).filter((v) => v.startsWith('dcp_session='))[0] || '';
  if (!session) throw Object.assign(new Error('ApexSlide 登录未返回 dcp_session'), { code: 'automation_disabled' });
  cfg.cookie = session;
  try {
    if (cfg.configFile && fs.existsSync(cfg.configFile)) {
      const saved = JSON.parse(fs.readFileSync(cfg.configFile, 'utf8'));
      saved.cookie = session;
      fs.writeFileSync(cfg.configFile, JSON.stringify(saved, null, 2));
    }
  } catch { /* 会话仍可继续使用 */ }
  return session;
}

export function apexAutomationStatus(agent) {
  const cfg = resolveApexAutomationConfig();
  return {
    ok: true,
    enabled: cfg.enabled,
    baseUrl: cfg.baseUrl,
    id: cfg.enabled ? cfg.id : '',
    expectedSubId: String((agent && agent.store.state.apexSubId) || cfg.subId || 'op_001'),
    configuredSubId: cfg.subId || '',
    message: cfg.enabled ? '自动化备料已启用（授权内免点击）' : '未配置 ApexSlide 自动化令牌，备料桥已关闭',
    running: Boolean(agent && agent._apexPrepRunning),
    last: (agent && agent._apexPrep) || (agent && agent.store.state.apexPrepLast) || null,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

async function apexApi(cfg, method, pathname, { body, sessionId, timeoutMs = 20000 } = {}) {
  const headers = {
    'x-session-id': sessionId || 'streamx-runner',
    accept: 'application/json',
  };
  if (cfg.cookie || (cfg.username && cfg.password)) {
    headers.cookie = await ensureApexAuth(cfg);
  } else if (cfg.token) {
    headers.authorization = `Bearer ${cfg.token}`;
  } else {
    throw Object.assign(new Error('ApexSlide 未配置登录凭据或自动化令牌'), { code: 'automation_disabled' });
  }
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      res = await request(`${cfg.baseUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        timeoutMs,
      });
      if (res.status < 500 || attempt === 2) break;
      await delay(2000 * (attempt + 1));
    }
    if (res.status === 401 && cfg.username && cfg.password) {
      cfg.cookie = '';
      headers.cookie = await ensureApexAuth(cfg);
      res = await request(`${cfg.baseUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        timeoutMs,
      });
    }
  } catch (error) {
    const err = new Error(`连接 ApexSlide 失败：${error?.message || error}`);
    err.code = 'E_APEX_NETWORK';
    throw err;
  }
  let data = null;
  try {
    data = res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = (data && data.error) || `E_APEX_HTTP_${res.status}`;
    err.path = pathname;
    throw err;
  }
  return data || {};
}

async function apexWhoAmI(cfg, sessionId) {
  const data = await apexApi(cfg, 'GET', '/api/automation/whoami', { sessionId });
  const user = data && data.user ? data.user : {};
  const automation = data && data.automation ? data.automation : null;
  return {
    subId: String(user.sub_id || '').trim(),
    userId: Number(user.id || 0),
    username: String(user.username || ''),
    displayName: String(user.display_name || ''),
    automationId: automation ? String(automation.id || '') : '',
    scopes: automation && Array.isArray(automation.scopes) ? automation.scopes : [],
  };
}

function normalizeOwnerSubId(agent, cfg) {
  // 运行时 state 是权威 owner；配置文件只用于初始化/展示，避免“改配置但不改状态”造成半切换。
  return String(agent.store.state.apexSubId || cfg.subId || process.env.STREAMX_APEX_SUB_ID || 'op_001').trim();
}

function assertOwnerMatch(agent, cfg, actor) {
  const expected = normalizeOwnerSubId(agent, cfg);
  if (!actor.subId) {
    const error = new Error('ApexSlide 自动化令牌没有绑定操作账号（sub_id）');
    error.code = 'automation_actor_missing';
    error.status = 403;
    throw error;
  }
  if (expected && actor.subId !== expected) {
    const error = new Error(`ApexSlide 自动化令牌归属 ${actor.subId}，与配置 owner ${expected} 不一致；已拒绝备料`);
    error.code = 'E_APEX_OWNER_MISMATCH';
    error.status = 409;
    error.details = { expected, actorSubId: actor.subId };
    throw error;
  }
  if (!agent.store.state.apexSubId && cfg.subId) {
    agent.store.state.apexSubId = cfg.subId;
    agent.store.save();
  }
  return expected;
}

function makeTrace() {
  return STEP_DEFS.map(([step, id, name]) => ({ step, id, name, ok: false, skipped: true, message: '' }));
}

function finishTrace(trace, fromStep, reason) {
  for (const t of trace) {
    if (t.step >= fromStep && t.skipped) t.message = t.message || reason || '前置步骤未完成，跳过';
  }
}

function dramaKeyOf(source, baseId) {
  return `${source || 'apex'}:${baseId || ''}`;
}

function nowIso() {
  return new Date().toISOString();
}

function safeCatalog(agent) {
  try {
    return listApexCatalog(agent);
  } catch {
    return null;
  }
}

function manifestAvailableDramas(catalog, language, category = '') {
  const out = [];
  if (!catalog || !Array.isArray(catalog.dramas)) return out;
  const cat = String(category || language || '').toLowerCase();
  for (const d of catalog.dramas) {
    if (language && String(d.lang || '').toLowerCase() !== language) continue;
    if (!d.episodeCount || d.missingFiles > 0) continue;
    if (!d.promoOk) continue;
    const total = Number(d.seriesTotal || d.episodeCount || 0);
    if (total > 0 && Number(d.episodeCount) < total) continue;
    const dub = d.dub || {};
    if (cat && cat !== 'th') {
      const verified = Array.isArray(dub.verified_langs) ? dub.verified_langs.map((x) => String(x).toLowerCase()) : [];
      if (!verified.includes(cat)) continue;
    }
    if (cat === 'th') {
      const platform = Array.isArray(dub.platform_langs) ? dub.platform_langs.map((x) => String(x).toLowerCase()) : [];
      if (!platform.includes('th') && String(d.lang || '').toLowerCase() !== 'th') continue;
    }
    out.push(d);
  }
  return out;
}

function pickSections(detail, limit) {
  const rows = Array.isArray(detail && detail.sections) ? detail.sections.slice() : [];
  const score = (s) => (s.blob_sha256 ? 0 : 1);
  rows.sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    if (sa !== sb) return sa - sb;
    return Number(a.series_no || 0) - Number(b.series_no || 0);
  });
  const take = Number(limit) > 0 ? Math.max(1, Number(limit)) : rows.length;
  return rows.slice(0, take).map((s) => String(s.section_id));
}

function categoryQuery(language, category) {
  const cat = String(category || language || '').toLowerCase();
  if (cat === 'th') return { dub: 'th', page: '1', claim: 'any' };
  const lang = String(language || cat).toLowerCase();
  return { lang, audio: cat, verify: 'verified', dub: 'all', page: '1', claim: 'any' };
}

async function runStepSearch(cfg, language, sessionId, trace, opts = {}) {
  const target = Math.max(1, Math.min(200, Number(opts.target) || 24));
  const items = [];
  const seen = new Set();
  let page = 1;
  while (page <= 8 && items.length < target) {
    const q = new URLSearchParams({ ...categoryQuery(language, opts.category), page: String(page) });
    if (opts.baseId) q.set('q', String(opts.baseId));
    const data = await apexApi(cfg, 'GET', `/api/assets?${q.toString()}`, { sessionId });
    const pageItems = (Array.isArray(data.items) ? data.items : [])
      .filter((it) => !opts.baseId || String(it.base_id || '') === String(opts.baseId))
      .filter((it) => !opts.source || String(it.source || '') === String(opts.source));
    if (!pageItems.length) break;
    for (const item of pageItems) {
      const key = `${item.source}:${item.base_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
    if (pageItems.length < 24) break;
    page += 1;
  }
  const usable = items.filter((it) => Number(it.sections_total || 0) > 0 || Number(it.sections_ready || 0) > 0)
    .filter((it) => {
      // 已有归属认领但链接未就绪；generic App-only 在策略允许时可进入下载。
      if (!it.link_status) return true;
      if (cfg.allowAppOnly && it.link_error === 'generic_app_link') return it.link_status === 'ok';
      return it.link_status === 'ok' && it.link_error !== 'generic_app_link';
    });
  usable.sort((a, b) => {
    const ar = Number(a.sections_ready || 0) > 0 ? 0 : 1;
    const br = Number(b.sections_ready || 0) > 0 ? 0 : 1;
    if (ar !== br) return ar - br;
    return Number(b.sections_ready || 0) - Number(a.sections_ready || 0);
  });
  trace[0].ok = true;
  trace[0].skipped = false;
  trace[0].message = `查到 ${items.length} 部素材，其中 ${usable.length} 部含分集`;
  trace[0].data = { total: items.length, usable: usable.length, category: catFor(opts, language), pages: page };
  return usable;
}

function catFor(opts, language) {
  return String(opts?.category || language || '').toLowerCase();
}

async function runStepClaim(cfg, candidates, existingClaims, allowClaimNew, sessionId, trace, needsUser) {
  const claimed = [];
  const conflicts = [];
  const created = [];
  for (const item of candidates) {
    const source = String(item.source || '');
    const baseId = String(item.base_id || '');
    if (!source || !baseId) continue;
    const key = dramaKeyOf(source, baseId);
    let claim = existingClaims.get(key) || null;
    if (!claim) {
      if (!allowClaimNew) {
        needsUser.push({ dramaKey: key, code: 'E_CLAIM_NOT_AUTHORIZED', message: '未授权自动领取新剧（allowClaimNew=false）' });
        continue;
      }
      try {
        const res = await apexApi(cfg, 'POST', '/api/claims', { body: { source, base_id: baseId }, sessionId });
        claim = Object.assign({ source, base_id: baseId }, res.claim || {});
        created.push(key);
      } catch (error) {
        if (error.code === 'already_claimed') {
          conflicts.push({ dramaKey: key, code: error.code, message: '已被其他账号领取' });
          continue;
        }
        if (['drama_inactive', 'asset_not_found'].includes(error.code)) {
          conflicts.push({ dramaKey: key, code: error.code, message: error.message });
          continue;
        }
        throw error;
      }
    }
    if (claim) {
      claimed.push({ item, key, source, baseId, claim });
      existingClaims.set(key, claim);
    }
  }
  trace[2].ok = claimed.length > 0;
  trace[2].skipped = false;
  trace[2].message = `可用 ${claimed.length} 部（新领取 ${created.length}，跳过冲突 ${conflicts.length}）`;
  trace[2].data = { claimed: claimed.map((c) => c.key), created, conflicts };
  return claimed;
}

async function refreshClaims(cfg, sessionId, candidates = []) {
  const baseIds = [...new Set(candidates.map((c) => String(c.base_id || '')).filter(Boolean))].slice(0, 50);
  const q = baseIds.length ? `&base_ids=${encodeURIComponent(baseIds.join(','))}` : '';
  const data = await apexApi(cfg, 'GET', `/api/claims?scope=mine${q}`, { sessionId });
  return new Map((Array.isArray(data.items) ? data.items : []).map((c) => [dramaKeyOf(c.source, c.base_id), c]));
}

async function runStepLink(cfg, claimed, allowClaimNew, sessionId, trace, opts, needsUser) {
  const ready = [];
  const deadline = Date.now() + Math.max(10000, Number(opts.linkTimeoutMs) || 180000);
  for (const entry of claimed) {
    let claim = entry.claim;
    if (claim.link_status !== 'ok' || !claim.drama_url) {
      if (claim.link_status !== 'queued') {
        try {
          await apexApi(cfg, 'POST', `/api/claims/${encodeURIComponent(claim.id)}/link`, { sessionId });
        } catch (error) {
          if (error.code !== 'insufficient_scope' && error.status !== 202) throw error;
        }
      }
      while (Date.now() < deadline) {
        await delay(Math.max(200, Number(opts.pollMs) || 5000));
        const fresh = await refreshClaims(cfg, sessionId, claimed.map((c) => c.item));
        claim = fresh.get(entry.key) || claim;
        if (claim.link_status === 'ok' && claim.drama_url) break;
        if (claim.link_status === 'error' || claim.link_status === 'no_sub_id') break;
      }
    }
    if (claim.link_error === 'generic_app_link' && !cfg.allowAppOnly) {
      needsUser.push({ dramaKey: entry.key, code: 'E_LINK_GENERIC_APP', message: '仅取得 App/通用链接，不是单剧专属链接；按当前策略不自动下载' });
      continue;
    }
    if (claim.link_status === 'ok' && claim.drama_url) {
      entry.claim = claim;
      ready.push(entry);
    } else if (Date.now() >= deadline) {
      trace[3].ok = ready.length > 0;
      trace[3].skipped = false;
      trace[3].message = '领链等待超时，稍后可重试';
      trace[3].data = { ready: ready.map((r) => r.key), pending: [entry.key] };
      trace[3].retryable = true;
      return { ready, timedOut: true };
    } else {
      needsUser.push({ dramaKey: entry.key, code: claim.link_status === 'no_sub_id' ? 'E_LINK_NO_SUB_ID' : 'E_LINK_FAILED', message: claim.link_error || `领链状态 ${claim.link_status}` });
    }
  }
  trace[3].ok = ready.length > 0;
  trace[3].skipped = false;
  trace[3].message = `领链就绪 ${ready.length} 部`;
  trace[3].data = { ready: ready.map((r) => r.key) };
  return { ready, timedOut: false };
}

async function runStepRequest(cfg, linked, sessionId, trace, opts, needsUser, waiting) {
  const requested = [];
  const rawSections = Number(opts.sectionsPerDrama);
  const sectionsPerDrama = Number.isFinite(rawSections) && rawSections > 0 ? Math.max(1, Math.min(200, rawSections)) : 0;
  for (const entry of linked) {
    const detail = await apexApi(cfg, 'GET', `/api/assets/${encodeURIComponent(entry.source)}/${encodeURIComponent(entry.baseId)}`, { sessionId });
    const sectionIds = pickSections(detail, sectionsPerDrama);
    if (!sectionIds.length) {
      needsUser.push({ dramaKey: entry.key, code: 'E_NO_SECTIONS', message: '该剧暂无可用分集' });
      continue;
    }
    const res = await apexApi(cfg, 'POST', '/api/library/request', {
      body: { source: entry.source, base_id: entry.baseId, section_ids: sectionIds },
      sessionId,
    });
    const ready = Array.isArray(res.ready) ? res.ready.length : 0;
    const queued = Array.isArray(res.queued) ? res.queued.length : 0;
    const blocked = Array.isArray(res.blocked) ? res.blocked : [];
    if (!ready && !queued) {
      needsUser.push({ dramaKey: entry.key, code: 'E_SECTIONS_BLOCKED', message: blocked.map((b) => b.reason || 'blocked').join(',') || '分集请求被拒绝' });
      continue;
    }
    requested.push({ key: entry.key, source: entry.source, baseId: entry.baseId, sectionIds, ready, queued });
  }
  trace[4].ok = requested.length > 0;
  trace[4].skipped = false;
  trace[4].message = `已请求下载 ${requested.length} 部（共 ${requested.reduce((n, r) => n + r.sectionIds.length, 0)} 条分集）`;
  trace[4].data = { requested: requested.map((r) => ({ key: r.key, sections: r.sectionIds.length, ready: r.ready, queued: r.queued })) };
  if (!requested.length && !needsUser.length) waiting.push({ code: 'E_NOTHING_REQUESTED', message: '未产生下载请求' });
  return requested;
}

function verifyDramaInManifest(catalog, entry) {
  if (!catalog || !Array.isArray(catalog.dramas)) return null;
  return catalog.dramas.find((d) => dramaKeyOf(d.source, d.baseId) === entry.key) || null;
}

async function runStepVerify(agent, requested, trace, opts, needsUser, waiting) {
  const deadline = Date.now() + Math.max(5000, Number(opts.downloadTimeoutMs) || 120000);
  const verified = [];
  let pending = requested.slice();
  while (pending.length && Date.now() < deadline) {
    const catalog = safeCatalog(agent);
    const still = [];
    for (const entry of pending) {
      const drama = verifyDramaInManifest(catalog, entry);
      const total = Number(drama?.seriesTotal || 0);
      const full = Boolean(drama && drama.episodeCount > 0 && drama.missingFiles === 0 && (!total || Number(drama.episodeCount) >= total));
      if (full) {
        if (!drama.promoOk) {
          needsUser.push({ dramaKey: entry.key, code: 'E_PROMO_INVALID', message: (drama.promoErrors || []).join('；') || '推广链接未就绪' });
          continue;
        }
        // 供应链内部 key 是 source:base_id，导入端按 manifest 的 drama_key 匹配；
        // 校验通过时把两者同时带出，第 7 步优先使用 manifest key，避免“导入 0 条”。
        verified.push({ ...entry, manifestDramaKey: drama.dramaKey });
      } else {
        still.push(entry);
      }
    }
    pending = still;
    if (!pending.length) break;
    // 本地 ApexSlide Agent 完成下载后会刷新 handoff manifest；这里与云端文件列表并行兜底
    await delay(Math.max(300, Number(opts.pollMs) || 5000));
  }
  trace[5].ok = verified.length > 0;
  trace[5].skipped = false;
  trace[5].message = `校验通过 ${verified.length} 部${pending.length ? `，等待下载 ${pending.length} 部` : ''}`;
  trace[5].data = { verified: verified.map((v) => v.key), pending: pending.map((p) => p.key) };
  if (pending.length) {
    trace[5].retryable = true;
    waiting.push({ code: 'E_DOWNLOAD_WAITING', message: `${pending.length} 部素材仍在下载/等待 ApexSlide 本地助手刷新交接清单` });
  }
  return { verified, pending };
}

async function runStepHandoff(agent, verified, language, sessionId, trace, opts, needsUser) {
  if (!verified.length) {
    trace[6].ok = false;
    trace[6].skipped = false;
    trace[6].message = '没有校验通过的素材可交接';
    return { imported: 0, skipped: 0, errors: [] };
  }
  const result = await importApexAssets(agent, {
    dramaKeys: verified.map((v) => v.manifestDramaKey || v.key),
    language,
    mode: opts.importMode === 'copy' ? 'copy' : 'hardlink',
    max: Math.max(1, Math.min(200, Number(opts.maxImport) || 50)),
  });
  const errors = Array.isArray(result.errors) ? result.errors : [];
  for (const e of errors) {
    needsUser.push({ code: e.code || 'E_IMPORT_FAILED', message: e.error || String(e) });
  }
  trace[6].ok = result.imported > 0 || (result.skipped > 0 && errors.length === 0);
  trace[6].skipped = false;
  trace[6].message = `导入 ${result.imported} 条，已存在跳过 ${result.skipped} 条${errors.length ? `，失败 ${errors.length} 条` : ''}`;
  trace[6].data = { imported: result.imported, skipped: result.skipped, total: result.total, errors: errors.slice(0, 10) };
  return { imported: result.imported, skipped: result.skipped, errors };
}

function publishState(agent, state) {
  agent._apexPrep = state;
  agent.store.state.apexPrepLast = {
    at: state.at,
    status: state.status,
    language: state.language,
    sessionId: state.sessionId,
    message: state.message,
    trace: state.trace.map((t) => ({ step: t.step, id: t.id, name: t.name, ok: t.ok, skipped: t.skipped, message: t.message })),
    needsUser: state.needsUser.slice(0, 20),
    waiting: state.waiting.slice(0, 20),
    imported: state.imported,
  };
  try {
    agent.store.save();
  } catch {
    /* 状态保存失败不影响主流程 */
  }
}

/**
 * 执行 7 步备料。返回结构：
 * { ok, status: 'OK'|'WAITING'|'NEEDS_USER'|'DISABLED', language, sessionId, trace[7], needsUser[], waiting[], imported }
 */
export async function runApexPrep(agent, opts = {}) {
  const cfg = resolveApexAutomationConfig();
  const language = String(opts.language || '').toLowerCase();
  const category = String(opts.category || language || '').toLowerCase();
  const sessionId = String(opts.sessionId || `apexprep-${Date.now().toString(36)}`).slice(0, 120);
  const trace = makeTrace();
  const needsUser = [];
  const waiting = [];
  const baseState = {
    at: nowIso(),
    status: 'NEEDS_USER',
    language,
    category,
    sessionId,
    trace,
    needsUser,
    waiting,
    imported: 0,
    message: '',
  };
  if (!cfg.enabled) {
    baseState.status = 'DISABLED';
    baseState.message = '未配置 ApexSlide 自动化令牌，备料桥已关闭（不发起任何调用）';
    finishTrace(trace, 1, baseState.message);
    publishState(agent, baseState);
    return { ok: false, ...baseState };
  }
  if (!language) {
    baseState.message = '缺少 language 参数';
    finishTrace(trace, 1, baseState.message);
    publishState(agent, baseState);
    return { ok: false, ...baseState };
  }
  const targetDramas = Math.max(1, Math.min(50, Number(opts.dramas) || 1));
  const allowClaimNew = opts.allowClaimNew === true || opts.allowClaimNew === 'true';
  try {
    // 步骤 0：确认 Bearer 令牌实际绑定的账号与本地配置一致，防止“归属写 A、令牌却是 B”。
    const actor = await apexWhoAmI(cfg, sessionId);
    assertOwnerMatch(agent, cfg, actor);
    // 步骤 1：查素材（按四类分类筛选）
    const candidates = await runStepSearch(cfg, language, sessionId, trace, { category, target: targetDramas + 6, baseId: opts.baseId, source: opts.source });

    // 步骤 2：判缺剧（本地 handoff manifest 已可用且完整的剧不算缺；已用完/已发布的剧默认跳过）
    const catalog = safeCatalog(agent);
    const usedByDrama = new Map();
    if (opts.excludeUsed !== false) {
      for (const used of Object.values((agent.store.state && agent.store.state.usedAssets) || {})) {
        const key = String(used?.dramaKey || '');
        if (!key) continue;
        const cur = usedByDrama.get(key) || { count: 0, total: 0 };
        cur.count += 1;
        cur.total = Math.max(cur.total, Number(used.seriesTotal) || 0);
        usedByDrama.set(key, cur);
      }
    }
    const usedDramas = new Set(
      [...usedByDrama.entries()].filter(([, v]) => v.total > 0 && v.count >= v.total).map(([k]) => k)
    );
    const available = manifestAvailableDramas(catalog, language, category).filter((d) => !usedDramas.has(dramaKeyOf(d.source, d.baseId)));
    const availableKeys = new Set(available.map((d) => dramaKeyOf(d.source, d.baseId)));
    const promoBlockedKeys = new Set(
      (Array.isArray(catalog?.dramas) ? catalog.dramas : [])
        .filter((d) => d.promoOk === false)
        .map((d) => dramaKeyOf(d.source, d.baseId))
    );
    const releasedKeys = new Set(Object.keys((agent.store.state && agent.store.state.releasedAssets) || {}));
    const releasedDramas = new Set(
      (Array.isArray(catalog?.dramas) ? catalog.dramas : [])
        .filter((d) => (Array.isArray(d.episodes) ? d.episodes : []).some((ep) => releasedKeys.has(String(ep.assetKey || ep.asset_key || ''))))
        .map((d) => dramaKeyOf(d.source, d.baseId))
    );
    const need = Math.max(0, targetDramas - available.length);
    trace[1].ok = true;
    trace[1].skipped = false;
    trace[1].message = `目标 ${targetDramas} 部，本地可用 ${available.length} 部，缺 ${need} 部`;
    trace[1].data = { targetDramas, available: available.length, need };
    if (need === 0) {
      finishTrace(trace, 3, '本地素材已满足目标数量，无需备料');
      baseState.status = 'OK';
      baseState.message = trace[1].message;
      publishState(agent, baseState);
      return { ok: true, ...baseState };
    }

    // 步骤 3：领取（只从缺的剧里选，不重复领取）
    const freshCandidates = [];
    const seenBase = new Set();
    for (const item of candidates) {
      const key = dramaKeyOf(item.source, item.base_id);
      if (availableKeys.has(key) || usedDramas.has(key) || promoBlockedKeys.has(key) || releasedDramas.has(key) || seenBase.has(key)) continue;
      seenBase.add(key);
      freshCandidates.push(item);
      if (freshCandidates.length >= need) break;
    }
    if (!freshCandidates.length) {
      trace[2].ok = false;
      trace[2].skipped = false;
      trace[2].message = '没有可用的新剧候选';
      needsUser.push({ code: 'E_NO_CANDIDATES', message: `语种 ${language} 下没有可领取的新剧` });
      finishTrace(trace, 4, '无候选素材');
      baseState.status = 'NEEDS_USER';
      baseState.message = trace[2].message;
      publishState(agent, baseState);
      return { ok: false, ...baseState };
    }
    const existingClaims = await refreshClaims(cfg, sessionId, freshCandidates);
    const claimed = await runStepClaim(cfg, freshCandidates, existingClaims, allowClaimNew, sessionId, trace, needsUser);

    // 步骤 4：领链
    if (!claimed.length) {
      trace[3].skipped = false;
      trace[3].ok = false;
      trace[3].message = '没有已领取的剧，无法领链';
      finishTrace(trace, 5, '无可用领取');
      baseState.status = 'NEEDS_USER';
      baseState.message = '没有可用领取的剧（可能已被占用或未授权领取）';
      publishState(agent, baseState);
      return { ok: false, ...baseState };
    }
    const link = await runStepLink(cfg, claimed, allowClaimNew, sessionId, trace, opts, needsUser);
    if (link.timedOut) {
      finishTrace(trace, 5, '领链超时');
      baseState.status = 'WAITING';
      baseState.message = '领链等待超时，可稍后重试';
      publishState(agent, baseState);
      return { ok: false, ...baseState };
    }
    if (!link.ready.length) {
      finishTrace(trace, 5, '领链失败');
      baseState.status = 'NEEDS_USER';
      baseState.message = '领链未就绪（需登录/检查上游或人工处理）';
      publishState(agent, baseState);
      return { ok: false, ...baseState };
    }

    // 步骤 5：请求下载（本机 ApexSlide 助手处理后落盘）
    const requested = await runStepRequest(cfg, link.ready, sessionId, trace, opts, needsUser, waiting);
    if (!requested.length) {
      finishTrace(trace, 6, '没有可用下载请求');
      baseState.status = 'NEEDS_USER';
      baseState.message = '分集请求未通过';
      publishState(agent, baseState);
      return { ok: false, ...baseState };
    }

    // 步骤 6：校验（manifest 文件齐全 + 推广链接有效）
    const verify = await runStepVerify(agent, requested, trace, opts, needsUser, waiting);

    // 步骤 7：回写导入
    let handoff = { imported: 0, skipped: 0, errors: [] };
    if (verify.verified.length) {
      handoff = await runStepHandoff(agent, verify.verified, language, sessionId, trace, opts, needsUser);
    } else {
      trace[6].skipped = false;
      trace[6].ok = false;
      trace[6].message = '暂无可交接素材';
    }
    baseState.imported = handoff.imported;

    if (needsUser.length) {
      baseState.status = 'NEEDS_USER';
      baseState.message = needsUser[0].message || '需要人工处理';
    } else if (verify.pending.length || waiting.length) {
      baseState.status = 'WAITING';
      baseState.message = waiting[0]?.message || '素材仍在准备中，可稍后重试';
    } else {
      baseState.status = 'OK';
      baseState.message = `备料完成：导入 ${handoff.imported} 条，跳过 ${handoff.skipped} 条`;
    }
    publishState(agent, baseState);
    return { ok: baseState.status === 'OK', ...baseState };
  } catch (error) {
    const code = error?.code || 'E_APEX_PREP';
    const isAuth = code === 'automation_disabled' || code === 'invalid_automation_token' || code === 'insufficient_scope' || code === 'automation_actor_missing' || code === 'E_APEX_OWNER_MISMATCH' || error?.status === 401 || error?.status === 403;
    needsUser.push({ code, message: error?.message || String(error) });
    baseState.status = isAuth ? 'DISABLED' : (code === 'E_APEX_NETWORK' || error?.status === 429 || error?.status >= 500 ? 'WAITING' : 'NEEDS_USER');
    baseState.message = isAuth
      ? `ApexSlide 自动化授权失败：${error?.message || code}`
      : `备料失败：${error?.message || code}${error?.path ? `（${error.path}）` : ''}${error?.status ? ` [HTTP ${error.status}]` : ''}`;
    const firstOpen = trace.find((t) => t.skipped);
    if (firstOpen) {
      firstOpen.skipped = false;
      firstOpen.ok = false;
      firstOpen.message = baseState.message;
      finishTrace(trace, firstOpen.step + 1, '前置步骤失败，跳过');
    }
    publishState(agent, baseState);
    return { ok: false, ...baseState };
  }
}

export function startApexPrep(agent, opts = {}) {
  if (agent._apexPrepRunning) {
    return { ok: true, started: false, running: true, state: agent._apexPrep || null };
  }
  agent._apexPrepRunning = true;
  const wait = Boolean(opts.wait);
  const p = runApexPrep(agent, opts).finally(() => {
    agent._apexPrepRunning = false;
  });
  if (wait) return p.then((state) => ({ ok: state.ok, started: true, running: false, state }));
  p.catch(() => {});
  return { ok: true, started: true, running: true, state: agent._apexPrep || null };
}

// v1.9：四类库存/链接就绪/本机状态统一视图。只读，不触发下载。
export async function supplyOverview(agent) {
  const cfg = resolveApexAutomationConfig();
  const subId = String((agent.store.state && agent.store.state.apexSubId) || process.env.STREAMX_APEX_SUB_ID || 'op_001').trim();
  const out = {
    ok: true,
    productionOwner: subId,
    automationEnabled: cfg.enabled,
    facets: null,
    categories: [],
    local: { dramas: 0, completeDramas: 0, episodes: 0, imported: 0 },
    prep: apexAutomationStatus(agent),
  };
  let facets = null;
  try {
    const res = await request(`${cfg.baseUrl}/LIKEUdrama/api/${encodeURIComponent(subId)}/facets`, {
      headers: { accept: 'application/json' },
      timeoutMs: 20000,
    });
    facets = res.json();
  } catch (error) {
    out.facetsError = String(error?.message || error);
  }
  out.facets = facets;
  const themes = Array.isArray(facets?.themes) ? facets.themes : [];
  const themeByKey = new Map(themes.map((t) => [String(t.key || ''), t]));
  const labels = { ja: '日语配音', ar: '阿语配音', es: '西语配音', th: '泰语配音（平台）' };
  const conf = { ja: 'verified', ar: 'verified', es: 'verified', th: 'platform' };
  const catalog = (() => {
    try { return listApexCatalog(agent); } catch { return null; }
  })();
  const dramas = Array.isArray(catalog?.dramas) ? catalog.dramas : [];
  const imported = Object.values((agent.store.state && agent.store.state.contents) || {});
  for (const code of ['ja', 'ar', 'es', 'th']) {
    const t = themeByKey.get(`${code}-dub`) || {};
    const localDramas = dramas.filter((d) => String(d.lang || '').toLowerCase() === code);
    const complete = localDramas.filter((d) => Number(d.seriesTotal || d.episodeCount || 0) <= Number(d.episodeCount || 0) && Number(d.missingFiles || 0) === 0 && d.promoOk !== false);
    out.categories.push({
      code,
      label: labels[code],
      confidence: conf[code],
      total: Number(t.total || facets?.dubbed?.[code] || facets?.dub_platform?.[code] || 0),
      direct: Number(t.direct || 0),
      claimable: Number(t.claimable || 0),
      app: Number(t.app || 0),
      localDramas: localDramas.length,
      completeDramas: complete.length,
      localEpisodes: localDramas.reduce((n, d) => n + Number(d.episodeCount || 0), 0),
      importedContents: imported.filter((c) => String(c.language || '').toLowerCase() === code && String(c.ownerSubId || '') === String(subId)).length,
    });
    out.local.dramas += localDramas.length;
    out.local.completeDramas += complete.length;
    out.local.episodes += localDramas.reduce((n, d) => n + Number(d.episodeCount || 0), 0);
  }
  out.local.imported = imported.filter((c) => String(c.ownerSubId || '') === String(subId)).length;
  return out;
}

export async function supplyCatalog(agent, category, page = 1) {
  const cfg = resolveApexAutomationConfig();
  if (!cfg.enabled) throw new Error('未配置 ApexSlide 自动化令牌');
  const cat = String(category || 'ja').toLowerCase();
  const q = new URLSearchParams({ ...categoryQuery(cat, cat), page: String(Math.max(1, Number(page) || 1)) });
  const data = await apexApi(cfg, 'GET', `/api/assets?${q.toString()}`, { sessionId: `supply-catalog-${Date.now().toString(36)}` });
  const items = Array.isArray(data.items) ? data.items : [];
  return {
    ok: true,
    category: cat,
    items,
    total: Number(data.total || data.count || items.length),
    hasMore: Boolean(data.hasMore || data.next_page),
    page: Number(page) || 1,
  };
}

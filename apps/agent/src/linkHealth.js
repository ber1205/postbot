// 推广链接无副作用实测与健康缓存：防止发布后才暴露失败/回退链接
import { CloudError } from './cloud.js';

const GOOD_TTL_MS = 30 * 60 * 1000;
const BAD_TTL_MS = 10 * 60 * 1000;
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

function healthKey({ ownerSubId, language, source, baseId, goUrl }) {
  return [ownerSubId || '', language || '', source || '', baseId || '', goUrl || ''].join('|');
}

function isConcreteStoreUrl(raw) {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    if (host === 'play.google.com') return /^\/store\/apps\/details/.test(u.pathname) && Boolean(u.searchParams.get('id'));
    if (host === 'apps.apple.com' || host.endsWith('.apps.apple.com') || host === 'itunes.apple.com') {
      return /\/app\//i.test(u.pathname) || /\/id\d+/.test(u.pathname + u.search);
    }
    return false;
  } catch {
    return false;
  }
}

function isGenericFallback(raw, apexBase = 'https://apexslide.cc.cd') {
  try {
    const u = new URL(raw, apexBase);
    const host = u.hostname.toLowerCase();
    if (/(^|\.)apexslide\.cc\.cd$/.test(host)) {
      if (/\/app\/app(\/|$)/.test(u.pathname)) return true;
      if (/\/go\//.test(u.pathname)) return true;
      return false;
    }
    if (host === 'play.google.com' && /\/store\/search/.test(u.pathname)) return true;
    if ((host === 'apps.apple.com' || host.endsWith('.apps.apple.com')) && /\/search|\/us\/search/.test(u.pathname)) return true;
    return false;
  } catch {
    return true;
  }
}

function classifyTarget(raw) {
  const url = String(raw || '').trim();
  if (!url) return { ok: false, code: 'E_LINK_EMPTY', reason: '跳转目标为空' };
  if (isGenericFallback(url)) return { ok: false, code: 'E_LINK_FALLBACK', reason: '链接落到了通用回退页/搜索页' };
  if (isConcreteStoreUrl(url)) return { ok: true, target: url };
  try {
    const u = new URL(url);
    // 非商店的具体活动/短剧落地域（cps-ad.honeyreels.com、r.reelsgo.tv 等）也视为具体目标，
    // 但必须不是 apexslide 自身的回退路由。
    if (/(^|\.)apexslide\.cc\.cd$/.test(u.hostname.toLowerCase())) {
      return { ok: false, code: 'E_LINK_FALLBACK', reason: '链接仍停留在 ApexSlide 回退页' };
    }
    return { ok: true, target: url };
  } catch {
    return { ok: false, code: 'E_LINK_FALLBACK', reason: '跳转目标不是有效 URL' };
  }
}

export async function verifyPromoLink(agent, content = {}, { force = false } = {}) {
  const goUrl = String(content.promoGoUrl || '').trim();
  const landingUrl = String(content.promoLandingUrl || '').trim();
  const source = String(content.apexSource || content.source || '').trim();
  const baseId = String(content.apexBaseId || '').trim();
  const language = String(content.language || '').trim().toLowerCase();
  const ownerSubId = String(content.ownerSubId || agent.store.state.apexSubId || 'op_001').trim();
  if (!goUrl) {
    return { ok: false, code: 'E_LINK_EMPTY', reason: '缺少本剧推广链接', checkedAt: new Date().toISOString(), cached: false };
  }
  if (!agent.store.state.linkHealth || typeof agent.store.state.linkHealth !== 'object') {
    agent.store.state.linkHealth = {};
  }
  const cache = agent.store.state.linkHealth;
  const key = healthKey({ ownerSubId, language, source, baseId, goUrl });
  const now = Date.now();
  const hit = cache[key];
  if (!force && hit && Number(hit.expiresAt || 0) > now) return { ...hit, cached: true };

  const checkedAt = new Date().toISOString();
  // App-only 策略：generic_app_link 是“App 内查看”的通用落地页，不能按普通落地页做健康判定。
  if (content.allowAppOnly && (content.appOnly || content.linkError === 'generic_app_link')) {
    const result = {
      ok: true,
      code: 'OK_APP_ONLY',
      reason: 'App-only 链接按策略放行',
      target: goUrl,
      status: 0,
      checkedAt,
      expiresAt: now + GOOD_TTL_MS,
      landingUrl,
      appOnly: true,
    };
    cache[key] = result;
    agent.store.save();
    agent.log(`推广链接实测 通过（App-only 策略放行，${source}/${baseId || '-'} ${language}）`);
    return { ...result, cached: false };
  }
  let result;
  try {
    const res = await fetch(goUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': MOBILE_UA, accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(9000),
    });
    const location = res.headers.get('location') || '';
    if (res.status >= 300 && res.status < 400 && location) {
      const abs = new URL(location, goUrl).toString();
      const target = classifyTarget(abs);
      if (target.ok) {
        result = { ok: true, code: 'OK', reason: '', target: target.target, status: res.status, checkedAt };
      } else {
        result = { ok: false, code: target.code, reason: target.reason, target: abs, status: res.status, checkedAt };
      }
    } else {
      const html = (await res.text().catch(() => '')).slice(0, 20000);
      if (/Preparing your link/i.test(html)) {
        result = { ok: false, code: 'E_LINK_PENDING', reason: 'ApexSlide 仍在向上游领链（Preparing your link）', status: res.status, checkedAt };
      } else if (/not available|notAvailable|暂时不可用|不可用/i.test(html)) {
        result = { ok: false, code: 'E_LINK_FALLBACK', reason: 'ApexSlide 返回链接不可用/回退页', status: res.status, checkedAt };
      } else {
        const urls = [...html.matchAll(/https?:\/\/[^\s"'<>\\]+/g)].map((m) => m[0].replace(/[),.;]+$/, ''));
        const concrete = urls.find((u) => {
          if (isConcreteStoreUrl(u)) return true;
          try {
            const host = new URL(u).hostname.toLowerCase();
            return !/(^|\.)apexslide\.cc\.cd$/.test(host) && !isGenericFallback(u);
          } catch {
            return false;
          }
        });
        const target = classifyTarget(concrete || '');
        if (target.ok) {
          result = { ok: true, code: 'OK', reason: '', target: target.target, status: res.status, checkedAt };
        } else {
          result = {
            ok: false,
            code: res.status >= 400 ? `E_LINK_HTTP_${res.status}` : 'E_LINK_NO_TARGET',
            reason: res.status >= 400 ? `推广链接返回 HTTP ${res.status}` : '页面未包含具体商店/活动目标，疑似通用回退页',
            status: res.status,
            checkedAt,
          };
        }
      }
    }
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || /timeout|aborted/i.test(String(error?.message || ''));
    result = {
      ok: false,
      code: timedOut ? 'E_LINK_TIMEOUT' : 'E_LINK_NETWORK',
      reason: timedOut ? '推广链接实测超时' : `推广链接实测失败：${error?.message || error}`,
      checkedAt,
    };
  }
  result = { ...result, checkedAt, expiresAt: now + (result.ok ? GOOD_TTL_MS : BAD_TTL_MS), landingUrl };
  cache[key] = result;
  const keys = Object.keys(cache);
  if (keys.length > 300) {
    keys.sort((a, b) => Number(cache[a]?.expiresAt || 0) - Number(cache[b]?.expiresAt || 0));
    for (const k of keys.slice(0, keys.length - 300)) delete cache[k];
  }
  agent.store.save();
  agent.log(`推广链接实测 ${result.ok ? '通过' : '失败'}（${source}/${baseId || '-'} ${language}）：${result.ok ? result.target : result.reason}`);
  return { ...result, cached: false };
}

export async function filterHealthyDramas(agent, dramas, lang) {
  const healthy = [];
  const skipped = [];
  const queue = [...(dramas || [])];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const drama = queue.shift();
      const promo = drama.promo || {};
      const check = await verifyPromoLink(agent, {
        promoGoUrl: promo.go_url || '',
        promoLandingUrl: promo.landing_url || '',
        apexSource: drama.source || '',
        apexBaseId: drama.base_id || '',
        language: drama.lang || lang,
        ownerSubId: promo.owner_sub_id || drama.ownerSubId || agent.store.state.apexSubId || 'op_001',
      }).catch((error) => ({ ok: false, code: 'E_LINK_CHECK', reason: error?.message || String(error) }));
      if (check.ok) healthy.push(drama);
      else skipped.push({ dramaKey: drama.dramaKey, name: drama.name || drama.title, reason: check.reason || check.code, code: check.code });
    }
  });
  await Promise.all(workers);
  return { healthy, skipped };
}

export function linkHealthSummary(agent, nowMs = Date.now()) {
  const cache = agent.store.state.linkHealth && typeof agent.store.state.linkHealth === 'object' ? agent.store.state.linkHealth : {};
  const entries = Object.entries(cache).map(([key, v]) => {
    const [ownerSubId, language, source, baseId] = String(key).split('|');
    return {
      ownerSubId,
      language,
      source,
      baseId,
      ok: Boolean(v.ok),
      code: v.code || '',
      reason: v.reason || '',
      target: v.target || '',
      status: v.status || 0,
      checkedAt: v.checkedAt || '',
      expiresAt: v.expiresAt || 0,
      expired: Number(v.expiresAt || 0) <= nowMs,
    };
  });
  entries.sort((a, b) => String(b.checkedAt).localeCompare(String(a.checkedAt)));
  return {
    total: entries.length,
    ok: entries.filter((e) => e.ok && !e.expired).length,
    failed: entries.filter((e) => !e.ok && !e.expired).length,
    entries: entries.slice(0, 40),
  };
}

export function assertLinkHealthy(check) {
  if (check?.ok) return;
  throw new CloudError(
    `推广链接实测未通过（${check?.code || 'E_LINK_UNHEALTHY'}）：${check?.reason || '链接不可用'}；已跳过该剧，请换同语种健康剧目或待上游恢复`,
    422,
    'E_PROMO_LINK_UNHEALTHY',
    { check }
  );
}

// 统一发布文案渲染：全篇恰好两个链接（本剧推广 go_url + 对应语种唯一推荐链接），简介文案中的 URL 会被清理。
const TEMPLATES = {
  ja: {
    cta: '今すぐ無料でアプリをダウンロードして、続きを最後まで見よう 👉',
    recommend: 'おすすめのドラマはこちら 👉',
    theme: 'ja-dub',
  },
  es: {
    cta: '¿Quieres ver el final? Descarga la app y mira el drama completo 👉',
    recommend: 'Más dramas recomendados 👉',
    theme: 'es-dub',
  },
  ar: {
    cta: 'هل تريد مشاهدة النهاية؟ حمّل التطبيق وشاهد الدراما كاملة 👉',
    recommend: 'دراما موصى بها 👉',
    theme: 'ar-dub',
  },
  th: {
    cta: 'อยากดูตอนจบใช่ไหม? ดาวน์โหลดแอปแล้วดูซีรีส์เต็มเรื่อง 👉',
    recommend: 'ซีรีส์แนะนำ 👉',
    theme: 'th-dub',
  },
  en: {
    cta: 'Watch the full drama — download the app now 👉',
    recommend: 'More recommended dramas 👉',
    theme: 'en-dub',
  },
};

const URL_RE = /https?:\/\/[^\s<>"']+/gi;

export function countUrls(text) {
  return (String(text || '').match(URL_RE) || []).length;
}

export function stripUrls(text) {
  return String(text || '')
    .replace(URL_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeApexLanding(url) {
  const raw = String(url || '').trim();
  return raw ? raw.replace(/\/+$/, '') : '';
}

export function expectedLandingUrl(lang, ownerSubId = 'op_001') {
  const template = TEMPLATES[String(lang || '').toLowerCase()] || TEMPLATES.en;
  return `https://apexslide.cc.cd/LIKEUdrama/${encodeURIComponent(ownerSubId)}/${template.theme}`;
}

export function validatePromoLinks({ language, promoGoUrl, promoLandingUrl, ownerSubId = 'op_001', source = '', baseId = '' }) {
  const errors = [];
  const lang = String(language || '').toLowerCase();
  const sub = String(ownerSubId || 'op_001');
  const go = String(promoGoUrl || '').trim();
  const landing = normalizeApexLanding(promoLandingUrl);
  if (!go) errors.push('缺少本剧推广链接');
  if (!landing) errors.push('缺少语种推荐链接');
  let m = null;
  if (go) {
    m = go.match(/^https:\/\/apexslide\.cc\.cd\/LIKEUdrama\/go\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)$/);
    if (!m) {
      errors.push('本剧推广链接格式不正确');
    } else {
      if (decodeURIComponent(m[1]) !== sub) errors.push(`推广链接账号应为 ${sub}`);
      const theme = TEMPLATES[lang]?.theme || `${lang}-dub`;
      if (decodeURIComponent(m[2]) !== theme) errors.push(`推广链接语种主题应为 ${theme}`);
      if (source && decodeURIComponent(m[3]) !== String(source)) errors.push('推广链接 source 与素材不一致');
      if (baseId && decodeURIComponent(m[4]) !== String(baseId)) errors.push('推广链接 base_id 与素材不一致');
    }
  }
  if (landing) {
    const expected = expectedLandingUrl(lang, sub);
    if (landing !== expected) errors.push(`推荐链接应为 ${expected}`);
  }
  return { ok: errors.length === 0, errors, goUrl: go, landingUrl: landing };
}

function xWeightedLength(text) {
  let total = 0;
  for (const ch of String(text || '')) {
    if (ch === '\n') { total += 1; continue; }
    total += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return total;
}

function fitXText({ cta, goUrl, desc, recommend, landingUrl }) {
  const suffix = `${recommend}\n${landingUrl}`;
  const fixedWeight = (s) => {
    // X 会把链接按 23 加权字符计
    return xWeightedLength(s.replace(URL_RE, 'x'.repeat(23)));
  };
  let d = desc;
  const build = (dText) => [cta, goUrl, dText, suffix].filter(Boolean).join('\n');
  while (d && fixedWeight(build(d)) > 278) d = d.slice(0, -1).trimEnd();
  if (fixedWeight(build(d)) > 278) {
    // 极端情况下缩短 CTA，但保留两个链接和推荐文案
    const shortCta = cta.replace(/👉/g, '').trim().slice(0, 24);
    const text = [shortCta, goUrl, d.slice(0, 40), recommend, landingUrl].join('\n');
    if (xWeightedLength(text.replace(URL_RE, 'x'.repeat(23))) <= 280) return text;
    return `${goUrl}\n${landingUrl}`;
  }
  return build(d);
}

export function buildCopySnapshot(content = {}, options = {}) {
  const lang = String(content.language || options.language || 'en').toLowerCase();
  const template = TEMPLATES[lang] || TEMPLATES.en;
  const title = String(options.title || content.title || '').trim();
  const goUrl = String(content.promoGoUrl || options.promoGoUrl || '').trim();
  const landingUrl = normalizeApexLanding(content.promoLandingUrl || options.promoLandingUrl || '');
  const ownerSubId = String(content.ownerSubId || options.ownerSubId || 'op_001');
  const descriptionRaw = String(content.description || options.description || '').trim();
  const desc = stripUrls(descriptionRaw).slice(0, 1800);
  const isApex = String(content.source || options.source || '') === 'apexslide' || Boolean(goUrl || landingUrl);

  if (!isApex) {
    return {
      title,
      description: descriptionRaw.slice(0, 5000),
      copyText: descriptionRaw.slice(0, 5000),
      xText: `${title}${descriptionRaw ? `\n${stripUrls(descriptionRaw).slice(0, 140)}` : ''}`.trim(),
      promoGoUrl: '',
      promoLandingUrl: '',
      urlCount: countUrls(descriptionRaw.slice(0, 5000)),
      language: lang,
      validation: { ok: true, errors: [] },
    };
  }

  const validation = validatePromoLinks({
    language: lang,
    promoGoUrl: goUrl,
    promoLandingUrl: landingUrl,
    ownerSubId,
    source: content.apexSource || options.apexSource || '',
    baseId: content.apexBaseId || options.apexBaseId || '',
  });
  const body = `${template.cta}\n${goUrl}${desc ? `\n\n${desc}` : ''}\n\n${template.recommend}\n${landingUrl}`;
  const xText = fitXText({ cta: template.cta, goUrl, desc: desc.slice(0, 120), recommend: template.recommend, landingUrl });
  return {
    title,
    description: body,
    copyText: body,
    xText,
    promoGoUrl: goUrl,
    promoLandingUrl: landingUrl,
    urlCount: countUrls(body),
    language: lang,
    validation: {
      ok: validation.ok && countUrls(body) === 2,
      errors: [
        ...validation.errors,
        ...(countUrls(body) !== 2 ? [`正文链接数量应为 2，实际为 ${countUrls(body)}`] : []),
      ],
    },
  };
}

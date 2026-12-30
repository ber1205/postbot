export function episodeSuffix(lang, no, key = '') {
  const code = String(lang || '').toLowerCase();
  const value = no !== '' && no !== undefined && no !== null ? String(no) : '';
  if (!value) {
    if (code === 'th') return `ตอนที่ ${key || ''}`;
    if (code === 'ar') return `الحلقة ${key || ''}`;
    if (code === 'ja') return `第${key || ''}話`;
    return `Episode ${key || ''}`;
  }
  if (code === 'es') return `Episodio ${value}`;
  if (code === 'th') return `ตอนที่ ${value}`;
  if (code === 'ar') return `الحلقة ${value}`;
  if (code === 'ja') return `第${value}話`;
  if (code === 'en') return `Episode ${value}`;
  return `Episode ${value}`;
}

/** 去掉旧标题里的中文“第N集”，生成对应语种标题。 */
export function localizeEpisodeTitle(title, lang) {
  const raw = String(title || '').trim();
  const m = raw.match(/^(.*?)\s*第\s*0*(\d{1,4})\s*集\s*$/);
  if (!m) return raw;
  return `${m[1].trim()} ${episodeSuffix(lang, m[2])}`.trim();
}

/**
 * v1.4 FIX-04：Facebook 发布目标合法性判定（云端门禁、绑定确认、矩阵对账共用）。
 * 规则：Facebook 只允许绑定到公共主页（target_type=page）且 target_id 必须为主页唯一标识，
 * 禁止个人主页回退、禁止 photo/me 等保留路径、禁止把显示名当 ID。
 */
export const FB_RESERVED_TARGETS = new Set([
  'l.php', 'l', 'm', 'wap', 'messenger', 'messenger_ads', 'inbox', 'home', 'create',
  'profile', 'account', 'accounts', 'jobs', 'careers', 'weather', 'recent', 'feeds',
  'filters', 'nearby', 'campus', 'games', 'page', 'pages', 'p', 'r', 'ajax', 'connect',
  'login', 'login.php', 'logout', 'logout.php', 'settings', 'friends', 'messages',
  'notifications', 'watch', 'marketplace', 'groups', 'gaming', 'video', 'reels',
  'bookmarks', 'memories', 'events', 'stories', 'feed', 'home.php', 'photo.php',
  'photos', 'photo', 'me', 'about', 'help', 'privacy', 'policies', 'ads', 'business',
  'share', 'sharer', 'share.php', 'dialog', 'plugins', 'search', 'hashtag', 'people',
  'places', 'saved', 'offers', 'fundraisers', 'live', 'permalink.php', 'story.php',
  'checkpoint', 'recover', 'r.php', 'reg', 'signup', 'mobile', 'lite',
]);

export function isValidFacebookTargetId(value: unknown): boolean {
  const v = String(value || '').trim();
  if (!v) return false;
  if (!/^(profile\.php\?id=\d+|\d+|[A-Za-z0-9._-]{2,80})$/.test(v)) return false;
  if (/\.php$/i.test(v) && !/^profile\.php\?id=\d+$/i.test(v)) return false;
  if (FB_RESERVED_TARGETS.has(v.toLowerCase())) return false;
  return true;
}

export function isValidFacebookPageTarget(type: unknown, id: unknown): boolean {
  if (String(type || '').trim().toLowerCase() !== 'page') return false;
  return isValidFacebookTargetId(id);
}

export function isValidFacebookPageRow(row: any): boolean {
  return isValidFacebookPageTarget(row?.target_type ?? row?.targetType, row?.target_id ?? row?.targetId);
}

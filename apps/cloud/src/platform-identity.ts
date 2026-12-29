/** 平台结果 URL 与幂等键辅助：只依赖字符串，便于单测与审计。 */

export function extractPlatformPostId(platform: string, url: string): string {
  const raw = String(url || '').trim();
  if (!raw) return '';
  const p = String(platform || '').toLowerCase();
  try {
    if (p === 'tiktok') {
      const m = raw.match(/\/(?:video|photo)\/(\d{6,})/);
      return m ? m[1] : '';
    }
    if (p === 'youtube') {
      const m = raw.match(/(?:youtu\.be\/|youtube\.com\/(?:shorts|watch\?v=|embed\/))([\w-]{6,})/);
      return m ? m[1] : '';
    }
    if (p === 'instagram') {
      const m = raw.match(/\/(?:p|reel|reels)\/([A-Za-z0-9_-]{5,})/);
      return m ? m[1] : '';
    }
    if (p === 'facebook') {
      const m = raw.match(/(?:\/reel\/|\/videos\/|\/posts\/|\/permalink\/)(\d{6,})/);
      if (m) return m[1];
      const q = raw.match(/[?&](?:story_fbid|fbid|v)=([^&#]+)/);
      return q ? q[1] : '';
    }
    if (p === 'x') {
      const m = raw.match(/\/status\/(\d{6,})/);
      return m ? m[1] : '';
    }
  } catch {
    return '';
  }
  return '';
}

export function platformUrlLooksPublished(platform: string, url: string): boolean {
  const raw = String(url || '').trim();
  if (!/^https?:\/\//i.test(raw)) return false;
  const p = String(platform || '').toLowerCase();
  if (p === 'tiktok') return /tiktok\.com\/(?:@[^/]+\/)?(?:video|photo)\/\d+/i.test(raw);
  if (p === 'youtube') return /(?:youtube\.com\/(?:shorts|watch\?v=)|youtu\.be\/)/i.test(raw);
  if (p === 'instagram') return /instagram\.com\/(?:p|reel|reels)\//i.test(raw);
  if (p === 'facebook') return /facebook\.com\//i.test(raw) && /\/(?:reel|videos|posts|permalink)\//i.test(raw);
  if (p === 'x') return /(?:x|twitter)\.com\/[^/]+\/status\//i.test(raw);
  return false;
}

export function isTerminalPublishStatus(status: string): boolean {
  return ['SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'].includes(String(status || '').toUpperCase());
}

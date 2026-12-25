/**
 * TikTok 登录态检测（自包含）
 * 只认 Studio 专属元素，不再用泛化的 header 判 ONLINE；
 * 显示名只取账号元素或主页链接中的 handle，不退回页面标题。
 */
export async function tiktokMeta(ctx: any): Promise<any> {
  const logs: string[] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const visible = (el: Element | null) => {
    if (!el) return false;
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const visibleInput = (selector: string) =>
    Array.from(document.querySelectorAll(selector)).some((el) => visible(el));
  const loginForm = () =>
    location.pathname.includes('/login') ||
    visibleInput('input[type="password"]') ||
    visibleInput('input[name="username"]');
  const appRoot = () =>
    document.querySelector(
      '[data-e2e="user-name"], [data-e2e="profile-icon"], [data-e2e="upload-icon"], [data-e2e="upload-btn"], a[href*="/tiktokstudio/upload"]'
    ) as HTMLElement | null;
  // TikTok Studio 新版上传页已改为文件选择区，不再提供旧版头像/上传图标选择器
  const studioShell = () =>
    location.pathname.startsWith('/tiktokstudio') &&
    !loginForm() &&
    (Boolean(
      document.querySelector(
        'input[type="file"][accept*="video"], input[type="file"], div[contenteditable="true"]'
      )
    ) ||
      /tiktok studio/i.test(document.title));

  try {
    logs.push(`url=${location.href}`);
    for (let i = 0; i < 40; i += 1) {
      if (loginForm()) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '检测到 TikTok 登录表单' };
      }
      if (appRoot() || studioShell()) break;
      await sleep(500);
    }

    if (!appRoot() && !studioShell()) {
      return {
        status: 'INCONCLUSIVE',
        logs,
        errorCode: 'E_CHECK_INCONCLUSIVE',
        errorMessage: `页面未出现 TikTok Studio 元素（当前 ${location.pathname}），可能未登录或仍在加载`,
      };
    }

    const nameEl = document.querySelector('[data-e2e="user-name"], [data-e2e="profile-icon"]');
    let displayName = (nameEl?.textContent || '').trim();
    const avatar = document.querySelector(
      '[data-e2e="profile-icon"] img, a[href^="/@"] img'
    ) as HTMLImageElement | null;
    if (!displayName) displayName = avatar?.alt || '';
    let handle = '';
    try {
      const href = Array.from(document.querySelectorAll('a[href^="/@"]'))
        .map((a) => a.getAttribute('href') || '')
        .find(Boolean);
      handle = href?.match(/^\/@([^/?#]+)/)?.[1] || '';
    } catch {
      /* ignore */
    }
    if (!displayName) displayName = handle;

    logs.push(`displayName=${displayName || '(empty)'} handle=${handle || '(empty)'}`);
    return {
      status: 'ONLINE',
      displayName: displayName || 'TikTok 账号',
      targets: [
        {
          type: 'account',
          name: displayName || 'TikTok 账号',
          id: handle || undefined,
          avatar: avatar?.src,
        },
      ],
      logs,
    };
  } catch (error: any) {
    return {
      status: 'INCONCLUSIVE',
      logs,
      errorCode: 'E_META_ERROR',
      errorMessage: String(error?.message || error),
    };
  }
}

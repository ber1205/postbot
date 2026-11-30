/**
 * Instagram 登录态检测（自包含）
 * 只使用登录路径/可见登录表单与主导航判断。
 */
export async function instagramMeta(ctx: any): Promise<any> {
  const logs: string[] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const visible = (el: Element | null) => {
    if (!el) return false;
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const visibleInput = (selector: string) =>
    Array.from(document.querySelectorAll(selector)).some((el) => visible(el));
  const appRoot = () =>
    document.querySelector(
      'svg[aria-label="Home"], svg[aria-label="首页"], a[href="/explore/"], nav, main'
    ) as HTMLElement | null;
  const loginForm = () =>
    location.pathname.includes('/accounts/login') ||
    visibleInput('input[name="username"]') ||
    visibleInput('input[name="password"]');

  try {
    logs.push(`url=${location.href}`);
    for (let i = 0; i < 20; i += 1) {
      if (loginForm()) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '检测到 Instagram 登录表单' };
      }
      if (appRoot()) break;
      await sleep(500);
    }

    if (!appRoot()) {
      return {
        status: 'INCONCLUSIVE',
        logs,
        errorCode: 'E_CHECK_INCONCLUSIVE',
        errorMessage: '页面未出现 Instagram 导航，可能仍在加载或被限制',
      };
    }

    const avatar = (
      document.querySelector('img[alt*="profile picture"], img[alt*="头像"]') ||
      document.querySelector('a[href^="/"] img[alt]')
    ) as HTMLImageElement | null;
    let displayName = (avatar?.alt || '')
      .replace(/'s profile picture$/i, '')
      .replace(/的头像$/, '')
      .trim();
    const username =
      (document.querySelector('a[href^="/"][role="link"]') as HTMLAnchorElement | null)?.getAttribute(
        'href'
      )?.replace(/\//g, '') || '';
    if (!displayName) displayName = username;

    logs.push(`displayName=${displayName || '(empty)'}`);
    return {
      status: 'ONLINE',
      displayName: displayName || 'Instagram 账号',
      targets: [
        {
          type: 'account',
          id: username,
          name: displayName || 'Instagram 账号',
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

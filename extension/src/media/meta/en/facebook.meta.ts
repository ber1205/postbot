/**
 * Facebook 登录态检测（自包含）
 * 只使用可见登录表单与导航壳判断，避免把隐藏文案当成未登录。
 */
export async function facebookMeta(ctx: any): Promise<any> {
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
      '[aria-label="Your profile"], div[role="navigation"], div[role="feed"], div[role="main"]'
    ) as HTMLElement | null;
  const loginForm = () =>
    location.pathname.includes('/login') ||
    (visibleInput('input[name="email"]') && visibleInput('input[name="pass"]')) ||
    (visibleInput('input[name="email"]') && visibleInput('input[type="password"]'));

  try {
    logs.push(`url=${location.href}`);
    for (let i = 0; i < 20; i += 1) {
      if (loginForm()) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '检测到 Facebook 登录表单' };
      }
      if (appRoot()) break;
      await sleep(500);
    }

    if (!appRoot()) {
      return {
        status: 'INCONCLUSIVE',
        logs,
        errorCode: 'E_CHECK_INCONCLUSIVE',
        errorMessage: '页面未出现 Facebook 导航壳，可能仍在加载',
      };
    }

    const profileBtn = document.querySelector(
      '[aria-label="Your profile"], [aria-label="你的个人主页"]'
    ) as HTMLElement | null;
    const avatar = (
      profileBtn?.querySelector('img') ||
      document.querySelector('div[role="navigation"] img[alt]')
    ) as HTMLImageElement | null;
    const displayName = (avatar?.alt || '').trim();

    logs.push(`displayName=${displayName || '(empty)'}`);
    return {
      status: 'ONLINE',
      displayName: displayName || 'Facebook 账号',
      targets: [
        {
          type: 'account',
          name: displayName || 'Facebook 账号',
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

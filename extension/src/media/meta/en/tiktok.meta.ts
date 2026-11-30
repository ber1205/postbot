/**
 * TikTok 登录态检测（自包含）
 * Studio 登录页与工作台应用壳分离判断。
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
  const appRoot = () =>
    document.querySelector(
      '[data-e2e="user-name"], [data-e2e="profile-icon"], [data-e2e="upload-icon"], header'
    ) as HTMLElement | null;
  const loginForm = () =>
    location.pathname.includes('/login') ||
    visibleInput('input[type="password"]') ||
    visibleInput('input[name="username"]');

  try {
    logs.push(`url=${location.href}`);
    for (let i = 0; i < 20; i += 1) {
      if (loginForm()) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '检测到 TikTok 登录表单' };
      }
      if (appRoot()) break;
      await sleep(500);
    }

    if (!appRoot()) {
      return {
        status: 'INCONCLUSIVE',
        logs,
        errorCode: 'E_CHECK_INCONCLUSIVE',
        errorMessage: '页面未出现 TikTok Studio 应用壳，可能仍在加载',
      };
    }

    const nameEl = document.querySelector('[data-e2e="user-name"], [data-e2e="profile-icon"]');
    let displayName = (nameEl?.textContent || '').trim();
    const avatar = document.querySelector(
      '[data-e2e="profile-icon"] img, header img'
    ) as HTMLImageElement | null;
    if (!displayName) displayName = avatar?.alt || '';
    if (!displayName) displayName = (document.title || '').replace(/\s*-\s*TikTok.*$/i, '').trim();

    logs.push(`displayName=${displayName || '(empty)'}`);
    return {
      status: 'ONLINE',
      displayName: displayName || 'TikTok 账号',
      targets: [
        {
          type: 'account',
          name: displayName || 'TikTok 账号',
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

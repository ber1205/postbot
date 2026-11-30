/**
 * YouTube 登录态检测（自包含）
 * 只使用确定性信号：登录域/登录表单/Studio 应用壳。
 */
export async function youtubeMeta(ctx: any): Promise<any> {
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
      'ytcp-app, ytcp-navigation-drawer, ytcp-account-section, #channel-name, ytcp-upload-dialog'
    ) as HTMLElement | null;
  const loginForm = () =>
    visibleInput('input[type="password"]') ||
    visibleInput('input[type="email"]') ||
    location.pathname.includes('/signin');

  try {
    logs.push(`url=${location.href}`);
    for (let i = 0; i < 20; i += 1) {
      if (location.hostname.includes('accounts.google.com')) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '跳转到 Google 登录页' };
      }
      if (loginForm()) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '检测到登录表单' };
      }
      const root = appRoot();
      if (root) break;
      await sleep(500);
    }

    const root = appRoot();
    if (!root) {
      return {
        status: 'INCONCLUSIVE',
        logs,
        errorCode: 'E_CHECK_INCONCLUSIVE',
        errorMessage: '页面未出现 Studio 应用壳，可能仍在加载或被拦截',
      };
    }

    const nameEl = document.querySelector(
      '#channel-name, ytcp-account-section #channel-name, #entity-name'
    );
    let displayName = (nameEl?.textContent || '').trim();
    if (!displayName) {
      const title = (document.title || '').replace(/\s*-\s*YouTube Studio.*$/i, '').trim();
      if (title && title.toLowerCase() !== 'youtube studio') displayName = title;
    }
    const avatarImg = document.querySelector('ytcp-account-section img, #avatar img') as
      | HTMLImageElement
      | null;
    const channelLink = document.querySelector('a[href*="/channel/"]') as HTMLAnchorElement | null;
    const match = channelLink?.href?.match(/\/channel\/([\w-]+)/);

    logs.push(`displayName=${displayName || '(empty)'}`);
    return {
      status: 'ONLINE',
      displayName: displayName || 'YouTube 账号',
      targets: [
        {
          type: 'channel',
          id: match?.[1],
          name: displayName || 'YouTube 频道',
          avatar: avatarImg?.src,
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

/**
 * X / Twitter 登录态与身份检测（自包含）。
 * 只使用确定性信号：登录路由/登录表单/侧边栏账号切换器或个人资料链接。
 */
export async function xMeta(_ctx: any): Promise<any> {
  const logs: string[] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const visible = (el: Element | null) => {
    if (!el) return false;
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const readIdentity = () => {
    let handle = '';
    let displayName = '';
    const switcher = document.querySelector("[data-testid='SideNav_AccountSwitcher_Button']");
    const switcherText = (switcher?.textContent || '').replace(/\s+/g, ' ').trim();
    const match = switcherText.match(/^(.*?)@([A-Za-z0-9_]{1,15})/);
    if (match) {
      displayName = match[1].trim();
      handle = match[2];
    }
    if (!handle) {
      const profileLink = document.querySelector(
        "a[data-testid='AppTabBar_Profile_Link']"
      ) as HTMLAnchorElement | null;
      const fromHref = profileLink?.getAttribute('href')?.replace(/^\//, '').split('/')[0] || '';
      if (fromHref && !['home', 'explore', 'search'].includes(fromHref)) handle = fromHref;
    }
    if (!handle) {
      const pathMatch = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})(\/|$)/);
      if (pathMatch && !['home', 'explore', 'compose', 'login', 'i', 'search', 'settings'].includes(pathMatch[1])) {
        handle = pathMatch[1];
      }
    }
    return { handle: handle.replace(/^@/, ''), displayName };
  };

  try {
    logs.push(`url=${location.href}`);
    for (let i = 0; i < 20; i += 1) {
      const path = location.pathname || '';
      if (path.startsWith('/login') || path.includes('/i/flow/login')) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '跳转到 X 登录页' };
      }
      const loginInput = document.querySelector("input[name='text']");
      if (visible(loginInput)) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '检测到 X 登录表单' };
      }
      const shell =
        document.querySelector("[data-testid='SideNav_AccountSwitcher_Button']") ||
        document.querySelector("[data-testid='AppTabBar_Profile_Link']") ||
        document.querySelector("[data-testid='primaryColumn']");
      if (shell) break;
      await sleep(500);
    }

    const shell =
      document.querySelector("[data-testid='SideNav_AccountSwitcher_Button']") ||
      document.querySelector("[data-testid='AppTabBar_Profile_Link']") ||
      document.querySelector("[data-testid='primaryColumn']");
    if (!shell) {
      return {
        status: 'INCONCLUSIVE',
        logs,
        errorCode: 'E_CHECK_INCONCLUSIVE',
        errorMessage: 'X 页面未出现应用壳，可能仍在加载或被拦截',
      };
    }

    const identity = readIdentity();
    logs.push(`handle=${identity.handle || '(empty)'}`);
    if (!identity.handle) {
      return {
        status: 'INCONCLUSIVE',
        logs,
        errorCode: 'E_IDENTITY_NOT_FOUND',
        errorMessage: '无法读取 X 当前账号 handle',
      };
    }
    const displayName = identity.displayName || `@${identity.handle}`;
    return {
      status: 'ONLINE',
      displayName,
      handle: identity.handle,
      targetId: identity.handle,
      targets: [
        {
          type: 'account',
          id: identity.handle,
          name: displayName,
          handle: identity.handle,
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

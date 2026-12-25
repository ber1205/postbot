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
  // 未登录访问 studio.youtube.com 会被重定向到 www.youtube.com 首页，右上角出现“登录/Sign in”
  const signInVisible = () =>
    Array.from(
      document.querySelectorAll(
        'a[href*="accounts.google.com"], ytd-button-renderer, tp-yt-paper-button, button, a'
      )
    ).some((el) => visible(el) && /^(sign in|登录|登入)$/i.test((el.textContent || '').trim()));

  const host = location.hostname.toLowerCase();
  const isStudio = host === 'studio.youtube.com';
  const isYouTubeWeb = /(^|\.)youtube\.com$/.test(host) && !isStudio;
  const noChannelPage = () => {
    const href = location.href || '';
    if (/channel_creation_token/i.test(href)) return true;
    const text = (document.body?.innerText || '').slice(0, 4000);
    return /创建频道|建立频道|Create a channel|Start a channel/i.test(text);
  };
  try {
    logs.push(`url=${location.href}`);
    for (let i = 0; i < 20; i += 1) {
      if (location.hostname.includes('accounts.google.com')) {
        return {
          status: 'NEEDS_LOGIN',
          logs,
          errorMessage: '需要登录 YouTube：请重新登录并选择已开通 YouTube 频道的 Google 账号',
        };
      }
      if (loginForm()) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '检测到登录表单' };
      }
      // 只有 Studio 才代表可发布的频道环境；www.youtube.com 重定向不判 ONLINE
      if (isStudio) {
        if (appRoot()) break;
      } else if (isYouTubeWeb) {
        if (noChannelPage()) {
          return {
            status: 'NEEDS_LOGIN',
            logs,
            errorCode: 'E_NO_CHANNEL',
            errorMessage: '已登录 Google，但该账号尚未开通 YouTube 频道，请先在浏览器中创建频道或改用已有频道的账号重新登录',
          };
        }
        if (signInVisible()) {
          return { status: 'NEEDS_LOGIN', logs, errorMessage: '页面出现登录入口，账号未登录' };
        }
        if (document.readyState === 'complete' && i >= 3) {
          return {
            status: 'NEEDS_LOGIN',
            logs,
            errorMessage: `未登录或未进入 YouTube Studio（当前页面 ${location.host}）`,
          };
        }
      }
      await sleep(500);
    }

    const root = isStudio ? appRoot() : null;
    if (!root) {
      if (isYouTubeWeb) {
        if (noChannelPage()) {
          return {
            status: 'NEEDS_LOGIN',
            logs,
            errorCode: 'E_NO_CHANNEL',
            errorMessage: '已登录 Google，但该账号尚未开通 YouTube 频道，请先在浏览器中创建频道或改用已有频道的账号重新登录',
          };
        }
        return {
          status: 'NEEDS_LOGIN',
          logs,
          errorMessage: `未登录：Studio 被重定向到 ${location.host}`,
        };
      }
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
